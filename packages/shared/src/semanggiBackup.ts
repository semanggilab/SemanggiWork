// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// T3-SH-061: coordinated backup of both SQLite stores plus attachments, and restore into a NEW profile.
// Snapshots use `VACUUM INTO` (a consistent copy including WAL content); live main files are never copied.
// Credentials are not carried: sensitive native tables are emptied in the snapshot and `secrets/` is never read.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const BACKUP_FORMAT = 1;
const MANIFEST_FILE = "manifest.json";

/** Native tables that can hold credentials or links to other machines; emptied in snapshots. */
const SENSITIVE_NATIVE_TABLES = [
  "auth_pairing_links",
  "auth_sessions",
  "peer_environment_links",
  "provider_session_runtime",
  "scheduled_task_webhook_deliveries",
  "scheduled_task_webhook_relay_deliveries",
] as const;

export type BackupManifest = {
  readonly format: number;
  readonly backupSetId: string;
  readonly createdAt: string;
  readonly build: { readonly semanggi: string; readonly t3Tag: string; readonly t3Commit: string };
  readonly schema: { readonly domainVersion: number; readonly nativeMigrationCount: number };
  readonly watermarks: {
    readonly nativeEventSequence: number | null;
    readonly domainAuditSequence: number | null;
  };
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }>;
  readonly attachments: {
    readonly referenced: number;
    readonly included: number;
    readonly missing: ReadonlyArray<string>;
  };
  readonly excluded: ReadonlyArray<string>;
  readonly scrubbedTables: ReadonlyArray<string>;
};

export type BackupInput = {
  readonly domainDbPath: string;
  readonly nativeDbPath: string;
  readonly attachmentsDir: string;
  readonly destination: string;
  readonly build: BackupManifest["build"];
  /** Runs while the barrier is held; the caller parks writers (admission, outbox, index dispatch). */
  readonly withBarrier?: <A>(body: () => A) => A;
  readonly now?: () => Date;
  readonly backupSetId?: string;
  /** Test hook to simulate a crash before the final manifest is written. */
  readonly crashBeforeManifest?: boolean;
};

export type BackupResult =
  | { readonly status: "complete"; readonly manifest: BackupManifest }
  | { readonly status: "refused"; readonly reason: "destination_exists" | "source_missing" };

const sha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

const vacuumInto = (source: string, target: string) => {
  const db = new NodeSqlite.DatabaseSync(source, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
};

const scalar = (db: NodeSqlite.DatabaseSync, sqlText: string): number | null => {
  try {
    const row = db.prepare(sqlText).get() as Record<string, number | null> | undefined;
    const value = row ? Object.values(row)[0] : null;
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
};

const integrityOk = (path: string): boolean => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    return rows.length === 1 && rows[0]?.integrity_check === "ok";
  } finally {
    db.close();
  }
};

const attachmentRefs = (nativeSnapshot: string): ReadonlyArray<string> => {
  const db = new NodeSqlite.DatabaseSync(nativeSnapshot, { readOnly: true });
  try {
    const refs = new Set<string>();
    for (const table of ["projection_thread_messages"]) {
      try {
        const columns = (
          db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        if (!columns.includes("attachments_json")) continue;
        for (const row of db
          .prepare(`SELECT attachments_json FROM ${table} WHERE attachments_json IS NOT NULL`)
          .all() as Array<{ attachments_json: string }>) {
          try {
            const parsed = JSON.parse(row.attachments_json) as Array<{ id?: unknown }>;
            for (const item of Array.isArray(parsed) ? parsed : []) {
              if (typeof item.id === "string" && !item.id.includes("..") && !item.id.includes("/"))
                refs.add(item.id);
            }
          } catch {
            // malformed attachment metadata is reported as no reference; the row stays in the snapshot
          }
        }
      } catch {
        // table missing in this schema
      }
    }
    return [...refs].sort();
  } finally {
    db.close();
  }
};

export const createBackup = (input: BackupInput): BackupResult => {
  if (NodeFS.existsSync(input.destination))
    return { status: "refused", reason: "destination_exists" };
  if (!NodeFS.existsSync(input.domainDbPath) || !NodeFS.existsSync(input.nativeDbPath)) {
    return { status: "refused", reason: "source_missing" };
  }
  const parent = NodePath.dirname(input.destination);
  NodeFS.mkdirSync(parent, { recursive: true });
  const staging = `${input.destination}.incomplete-${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.mkdirSync(staging, { mode: 0o700 });
  const barrier = input.withBarrier ?? (<A>(body: () => A) => body());
  try {
    barrier(() => {
      vacuumInto(input.domainDbPath, NodePath.join(staging, "semanggi.sqlite"));
      vacuumInto(input.nativeDbPath, NodePath.join(staging, "native.sqlite"));
    });
    // Scrub credentials from the native snapshot only (never from the live store).
    const nativeSnapshot = NodePath.join(staging, "native.sqlite");
    const scrubbed: string[] = [];
    const scrub = new NodeSqlite.DatabaseSync(nativeSnapshot);
    try {
      for (const table of SENSITIVE_NATIVE_TABLES) {
        const exists = scrub
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table);
        if (!exists) continue;
        scrub.exec(`DELETE FROM ${table}`);
        scrubbed.push(table);
      }
      scrub.exec("VACUUM");
    } finally {
      scrub.close();
    }
    const refs = attachmentRefs(nativeSnapshot);
    const missing: string[] = [];
    const attachmentFiles: string[] = [];
    if (NodeFS.existsSync(input.attachmentsDir)) {
      const root = NodePath.resolve(input.attachmentsDir);
      for (const entry of NodeFS.readdirSync(root).sort()) {
        const abs = NodePath.join(root, entry);
        if (
          NodeFS.lstatSync(abs).isFile() &&
          refs.some((id) => entry === id || entry.startsWith(`${id}.`))
        ) {
          NodeFS.mkdirSync(NodePath.join(staging, "attachments"), { recursive: true });
          NodeFS.copyFileSync(abs, NodePath.join(staging, "attachments", entry));
          attachmentFiles.push(`attachments/${entry}`);
        }
      }
    }
    for (const id of refs) {
      if (
        !attachmentFiles.some(
          (f) => NodePath.basename(f) === id || NodePath.basename(f).startsWith(`${id}.`),
        )
      )
        missing.push(id);
    }

    const domain = new NodeSqlite.DatabaseSync(NodePath.join(staging, "semanggi.sqlite"), {
      readOnly: true,
    });
    const native = new NodeSqlite.DatabaseSync(nativeSnapshot, { readOnly: true });
    let domainVersion = 0;
    let nativeMigrations = 0;
    let watermarks: BackupManifest["watermarks"];
    try {
      domainVersion = scalar(domain, "SELECT MAX(version) FROM sh_migrations") ?? 0;
      nativeMigrations = scalar(native, "SELECT COUNT(*) FROM effect_sql_migrations") ?? 0;
      watermarks = {
        nativeEventSequence: scalar(native, "SELECT MAX(sequence) FROM orchestration_events"),
        domainAuditSequence: scalar(domain, "SELECT MAX(sequence) FROM sh_audit"),
      };
    } finally {
      domain.close();
      native.close();
    }
    for (const file of ["semanggi.sqlite", "native.sqlite"]) {
      if (!integrityOk(NodePath.join(staging, file)))
        throw new Error(`Snapshot integrity check failed: ${file}`);
    }
    const files = ["semanggi.sqlite", "native.sqlite", ...attachmentFiles].map((path) => ({
      path,
      sha256: sha256(NodePath.join(staging, path)),
      bytes: NodeFS.statSync(NodePath.join(staging, path)).size,
    }));
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      backupSetId: input.backupSetId ?? NodeCrypto.randomUUID(),
      createdAt: (input.now ?? (() => new Date()))().toISOString(),
      build: input.build,
      schema: { domainVersion, nativeMigrationCount: nativeMigrations },
      watermarks,
      files,
      attachments: { referenced: refs.length, included: attachmentFiles.length, missing },
      excluded: ["credentials", "secrets/", "model-cache", "lancedb", "external-repositories"],
      scrubbedTables: scrubbed,
    };
    if (input.crashBeforeManifest) throw new Error("simulated crash before manifest");
    // Manifest last: a directory without it is an incomplete backup and is never offered for restore.
    NodeFS.writeFileSync(
      NodePath.join(staging, `${MANIFEST_FILE}.tmp`),
      JSON.stringify(manifest, null, 2),
    );
    NodeFS.renameSync(
      NodePath.join(staging, `${MANIFEST_FILE}.tmp`),
      NodePath.join(staging, MANIFEST_FILE),
    );
    NodeFS.renameSync(staging, input.destination);
    return { status: "complete", manifest };
  } catch (error) {
    if (!input.crashBeforeManifest) NodeFS.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
};

export type VerifyResult =
  | { readonly ok: true; readonly manifest: BackupManifest }
  | { readonly ok: false; readonly reason: string };

export const verifyBackup = (backupDir: string, supportedDomainVersion: number): VerifyResult => {
  const manifestPath = NodePath.join(backupDir, MANIFEST_FILE);
  if (!NodeFS.existsSync(manifestPath)) return { ok: false, reason: "incomplete_backup" };
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as BackupManifest;
  } catch {
    return { ok: false, reason: "manifest_unreadable" };
  }
  if (!manifest || typeof manifest !== "object")
    return { ok: false, reason: "manifest_unreadable" };
  if (manifest.format !== BACKUP_FORMAT) return { ok: false, reason: "unsupported_format" };
  if (
    !manifest.schema ||
    !Number.isSafeInteger(manifest.schema.domainVersion) ||
    !Array.isArray(manifest.files)
  )
    return { ok: false, reason: "manifest_unreadable" };
  if (manifest.schema.domainVersion > supportedDomainVersion)
    return { ok: false, reason: "schema_too_new" };
  const names = new Set<string>();
  for (const file of manifest.files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      names.has(file.path)
    )
      return { ok: false, reason: "manifest_unreadable" };
    names.add(file.path);
    if (
      file.path !== "semanggi.sqlite" &&
      file.path !== "native.sqlite" &&
      (!/^attachments\/[^/\\]+$/.test(file.path) ||
        [".", ".."].includes(file.path.slice("attachments/".length)))
    )
      return { ok: false, reason: "path_escape" };
    const abs = NodePath.resolve(backupDir, file.path);
    if (!abs.startsWith(`${NodePath.resolve(backupDir)}${NodePath.sep}`))
      return { ok: false, reason: "path_escape" };
    if (!NodeFS.existsSync(abs)) return { ok: false, reason: `missing_file:${file.path}` };
    if (
      file.path.startsWith("attachments/") &&
      !NodeFS.lstatSync(NodePath.join(backupDir, "attachments")).isDirectory()
    )
      return { ok: false, reason: "invalid_file:attachments" };
    if (!NodeFS.lstatSync(abs).isFile()) return { ok: false, reason: `invalid_file:${file.path}` };
    if (sha256(abs) !== file.sha256) return { ok: false, reason: `checksum_mismatch:${file.path}` };
    if (NodeFS.statSync(abs).size !== file.bytes)
      return { ok: false, reason: `size_mismatch:${file.path}` };
  }
  if (!names.has("semanggi.sqlite") || !names.has("native.sqlite"))
    return { ok: false, reason: "manifest_missing_database" };
  for (const db of ["semanggi.sqlite", "native.sqlite"]) {
    if (!integrityOk(NodePath.join(backupDir, db)))
      return { ok: false, reason: `integrity_failed:${db}` };
  }
  return { ok: true, manifest };
};

export type RestoreResult =
  | {
      readonly status: "restored";
      readonly manifest: BackupManifest;
      readonly orphanBindings: number;
      readonly indexReset: boolean;
      readonly unknownOperationsHeld: number;
    }
  | { readonly status: "refused"; readonly reason: string };

/** Restores into a profile directory that does not exist yet (or is empty). Never overwrites. */
export const restoreBackup = (input: {
  readonly backupDir: string;
  readonly profileDir: string;
  readonly supportedDomainVersion: number;
  readonly freeBytes?: number;
}): RestoreResult => {
  if (NodeFS.existsSync(input.profileDir) && NodeFS.readdirSync(input.profileDir).length > 0) {
    return { status: "refused", reason: "profile_not_empty" };
  }
  const verified = verifyBackup(input.backupDir, input.supportedDomainVersion);
  if (!verified.ok) return { status: "refused", reason: verified.reason };
  const manifest = verified.manifest;
  const need = manifest.files.reduce((sum, f) => sum + f.bytes, 0) * 2;
  if (input.freeBytes !== undefined && input.freeBytes < need)
    return { status: "refused", reason: "insufficient_disk" };

  const staging = `${input.profileDir}.restoring-${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.mkdirSync(NodePath.dirname(staging), { recursive: true });
  NodeFS.mkdirSync(staging, { mode: 0o700 });
  try {
    for (const file of manifest.files) {
      const dest = NodePath.join(
        staging,
        file.path === "native.sqlite" ? "statev2.sqlite" : file.path,
      );
      NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
      NodeFS.copyFileSync(NodePath.join(input.backupDir, file.path), dest);
    }
    const domainPath = NodePath.join(staging, "semanggi.sqlite");
    const nativePath = NodePath.join(staging, "statev2.sqlite");
    const domain = new NodeSqlite.DatabaseSync(domainPath);
    const native = new NodeSqlite.DatabaseSync(nativePath, { readOnly: true });
    let orphans = 0;
    let held = 0;
    let indexReset = false;
    try {
      domain.exec("BEGIN IMMEDIATE");
      const threads = new Set(
        (
          native.prepare("SELECT thread_id FROM projection_threads").all() as Array<{
            thread_id: string;
          }>
        ).map((r) => r.thread_id),
      );
      // Reconcile bindings: a binding whose native thread is absent is held, never silently kept active.
      for (const row of domain
        .prepare(
          "SELECT session_id, t3_thread_id FROM sh_thread_bindings WHERE binding_state != 'NEEDS_RECONCILIATION'",
        )
        .all() as Array<{ session_id: string; t3_thread_id: string }>) {
        if (!threads.has(row.t3_thread_id)) {
          domain
            .prepare(
              "UPDATE sh_thread_bindings SET binding_state='NEEDS_RECONCILIATION', revision=revision+1 WHERE session_id=?",
            )
            .run(row.session_id);
          orphans++;
        }
      }
      // Old unknown-outcome native operations are not auto-dispatched on the new profile.
      held = scalar(domain, "SELECT COUNT(*) FROM sh_thread_create_operations") ?? 0;
      // Derived indexes are not in the backup: reset the active vector generation so it is rebuilt.
      for (const table of ["sh_vector_active_generation", "sh_vector_jobs"]) {
        try {
          domain.exec(`DELETE FROM ${table}`);
          indexReset = true;
        } catch {
          // table absent in older schema
        }
      }
      domain.exec("COMMIT");
    } catch (error) {
      try {
        domain.exec("ROLLBACK");
      } catch {
        // no open transaction
      }
      throw error;
    } finally {
      domain.close();
      native.close();
    }
    if (!integrityOk(domainPath) || !integrityOk(nativePath))
      throw new Error("Restored profile failed integrity check.");
    NodeFS.mkdirSync(NodePath.dirname(input.profileDir), { recursive: true });
    if (NodeFS.existsSync(input.profileDir)) NodeFS.rmdirSync(input.profileDir);
    NodeFS.renameSync(staging, input.profileDir);
    return {
      status: "restored",
      manifest,
      orphanBindings: orphans,
      indexReset,
      unknownOperationsHeld: held,
    };
  } catch (error) {
    NodeFS.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
};
