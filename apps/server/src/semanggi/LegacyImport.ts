// @effect-diagnostics nodeBuiltinImport:off
// T3-SH-060: optional importer for a consistent legacy (Tauri/AHP era) SQLite backup.
// The source is opened read-only and never modified; credentials/AHP bindings are never imported.
// Result: projects/sections are mapped into the domain store; sessions become a read-only archive
// (no active binding). "Continue in T3" creates an unbound session with visible lineage.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import { normalizeName } from "./casefold.ts";
import { UNASSIGNED_PROJECT_ID } from "./Storage.ts";

const IMPORTER_VERSION = 1;
const MAX_DEPTH = 4;
const REDACTED = "[redacted]";

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{12,}/g,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*["']?[^\s"']{6,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

const redactSecrets = (text: string): { readonly text: string; readonly redacted: boolean } => {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return { text: out, redacted: out !== text };
};

export type ImportReport = {
  readonly fingerprint: string;
  readonly importerVersion: number;
  readonly sourceSchema: "legacy-v1";
  readonly counts: {
    readonly projects: number;
    readonly sections: number;
    readonly sessions: number;
    readonly messages: number;
    readonly excludedMessages: number;
    readonly redactedMessages: number;
    readonly flattenedSections: number;
  };
  readonly conflicts: ReadonlyArray<{
    readonly kind: "project" | "section";
    readonly oldId: string;
    readonly name: string;
    readonly renamedTo: string;
  }>;
  readonly unknownProjectMappedToUnassigned: boolean;
  readonly missingAttachments: number;
  readonly estimatedBytes: number;
};

export type ImportResult =
  | { readonly status: "unsupported_schema"; readonly missing: ReadonlyArray<string> }
  | {
      readonly status: "needs_decision";
      readonly previousRunId: string;
      readonly fingerprint: string;
    }
  | { readonly status: "preview"; readonly report: ImportReport }
  | {
      readonly status: "applied" | "replayed";
      readonly runId: string;
      readonly report: ImportReport;
    };

const REQUIRED: Record<string, ReadonlyArray<string>> = {
  projects: ["id", "name"],
  sections: ["id", "project_id", "name"],
  sessions: ["id", "project_id"],
  messages: ["id", "session_id", "text"],
};

const sha256File = (path: string): string =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

const openSource = (path: string) => new NodeSqlite.DatabaseSync(path, { readOnly: true });

type Row = Record<string, string | number | null | undefined>;
const text = (value: unknown): string => (typeof value === "string" ? value : String(value ?? ""));

const checkSchema = (db: NodeSqlite.DatabaseSync): ReadonlyArray<string> => {
  const missing: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED)) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (info.length === 0) {
      missing.push(table);
      continue;
    }
    const have = new Set(info.map((c) => text(c.name)));
    for (const column of columns) if (!have.has(column)) missing.push(`${table}.${column}`);
  }
  return missing;
};

const columns = (db: NodeSqlite.DatabaseSync, table: string): Set<string> =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => text(c.name)));

const uniqueName = (taken: Set<string>, name: string): string => {
  if (!taken.has(normalizeName(name))) return name;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? `${name} (imported)` : `${name} (imported ${n})`;
    if (!taken.has(normalizeName(candidate))) return candidate;
  }
};

type Plan = {
  readonly report: ImportReport;
  readonly projects: ReadonlyArray<{
    oldId: string;
    newId: string;
    name: string;
    isUnassigned: boolean;
  }>;
  readonly sections: ReadonlyArray<{
    oldId: string;
    newId: string;
    projectOld: string;
    parentOld: string | null;
    name: string;
    depth: number;
  }>;
  readonly sessions: ReadonlyArray<{
    oldId: string;
    newId: string;
    projectOld: string;
    sectionOld: string | null;
    mode: "work" | "code";
    title: string;
  }>;
  readonly messages: ReadonlyArray<{
    sessionOld: string;
    ord: number;
    role: string;
    text: string;
    redacted: boolean;
  }>;
};

// Deterministic new IDs: a repeated plan over the same source yields identical IDs.
const newId = (fingerprint: string, kind: string, oldId: string): string =>
  NodeCrypto.createHash("sha256")
    .update(`${fingerprint}\0${kind}\0${oldId}`)
    .digest("hex")
    .slice(0, 32);

const buildPlan = (
  source: NodeSqlite.DatabaseSync,
  target: NodeSqlite.DatabaseSync,
  fingerprint: string,
  sourceBytes: number,
): Plan => {
  const projectCols = columns(source, "projects");
  const sectionCols = columns(source, "sections");
  const sessionCols = columns(source, "sessions");
  const messageCols = columns(source, "messages");
  const takenProjects = new Set(
    (target.prepare("SELECT normalized_name FROM sh_projects").all() as Row[]).map((r) =>
      text(r.normalized_name),
    ),
  );
  const conflicts: Array<ImportReport["conflicts"][number]> = [];
  const projects: Array<Plan["projects"][number]> = [];
  let unknownMapped = false;
  const projectRows = source.prepare("SELECT * FROM projects ORDER BY id").all() as Row[];
  for (const row of projectRows) {
    const oldId = text(row.id);
    const name = text(row.name);
    const isUnknown = normalizeName(name) === "unknown" || normalizeName(name) === "unassigned";
    if (isUnknown) {
      unknownMapped = true;
      projects.push({ oldId, newId: UNASSIGNED_PROJECT_ID, name, isUnassigned: true });
      continue;
    }
    const finalName = uniqueName(takenProjects, name);
    if (finalName !== name) conflicts.push({ kind: "project", oldId, name, renamedTo: finalName });
    takenProjects.add(normalizeName(finalName));
    projects.push({
      oldId,
      newId: newId(fingerprint, "project", oldId),
      name: finalName,
      isUnassigned: false,
    });
  }
  void projectCols;
  const projectIds = new Set(projects.map((p) => p.oldId));

  const sectionRows = source.prepare("SELECT * FROM sections ORDER BY id").all() as Row[];
  const parentCol = sectionCols.has("parent_section_id")
    ? "parent_section_id"
    : sectionCols.has("parent_id")
      ? "parent_id"
      : null;
  const byId = new Map(sectionRows.map((r) => [text(r.id), r]));
  const depthOf = (id: string, seen = new Set<string>()): number => {
    const row = byId.get(id);
    const parent = row && parentCol && row[parentCol] != null ? text(row[parentCol]) : null;
    if (!parent || !byId.has(parent) || seen.has(id)) return 1;
    seen.add(id);
    return depthOf(parent, seen) + 1;
  };
  const sections: Array<Plan["sections"][number]> = [];
  let flattened = 0;
  const siblingNames = new Map<string, Set<string>>();
  const ordered = [...sectionRows]
    .filter((r) => projectIds.has(text(r.project_id)))
    .sort(
      (a, b) => depthOf(text(a.id)) - depthOf(text(b.id)) || text(a.id).localeCompare(text(b.id)),
    );
  const resolved = new Map<string, { newId: string; depth: number }>();
  for (const row of ordered) {
    const oldId = text(row.id);
    const rawParent = parentCol && row[parentCol] != null ? text(row[parentCol]) : null;
    let parentOld = rawParent && resolved.has(rawParent) ? rawParent : null;
    let depth = parentOld ? resolved.get(parentOld)!.depth + 1 : 1;
    if (depth > MAX_DEPTH) {
      // Preserve every section but cap the tree: attach to the deepest allowed ancestor.
      flattened++;
      parentOld = rawParent && resolved.has(rawParent) ? rawParent : null;
      let cursor = parentOld;
      while (cursor && resolved.get(cursor)!.depth >= MAX_DEPTH) {
        const up = byId.get(cursor);
        cursor = up && parentCol && up[parentCol] != null ? text(up[parentCol]) : null;
        if (cursor && !resolved.has(cursor)) cursor = null;
      }
      parentOld = cursor;
      depth = parentOld ? resolved.get(parentOld)!.depth + 1 : 1;
    }
    const scope = `${text(row.project_id)}\0${parentOld ?? ""}`;
    const taken = siblingNames.get(scope) ?? new Set<string>();
    const name = text(row.name);
    const finalName = uniqueName(taken, name);
    if (finalName !== name) conflicts.push({ kind: "section", oldId, name, renamedTo: finalName });
    taken.add(normalizeName(finalName));
    siblingNames.set(scope, taken);
    const id = newId(fingerprint, "section", oldId);
    resolved.set(oldId, { newId: id, depth });
    sections.push({
      oldId,
      newId: id,
      projectOld: text(row.project_id),
      parentOld,
      name: finalName,
      depth,
    });
  }
  void messageCols;

  const sessionRows = source.prepare("SELECT * FROM sessions ORDER BY id").all() as Row[];
  const sessions: Array<Plan["sessions"][number]> = [];
  for (const row of sessionRows) {
    const projectOld = text(row.project_id);
    if (!projectIds.has(projectOld)) continue;
    const sectionOld =
      row.section_id != null && resolved.has(text(row.section_id)) ? text(row.section_id) : null;
    const rawMode = sessionCols.has("mode") ? text(row.mode).toLowerCase() : "work";
    sessions.push({
      oldId: text(row.id),
      newId: newId(fingerprint, "session", text(row.id)),
      projectOld,
      sectionOld,
      mode: rawMode === "code" ? "code" : "work",
      title: sessionCols.has("title") && row.title ? text(row.title) : `Imported ${text(row.id)}`,
    });
  }
  const sessionIds = new Set(sessions.map((s) => s.oldId));
  const messages: Array<Plan["messages"][number]> = [];
  let excluded = 0;
  let redacted = 0;
  const order = messageCols.has("seq") ? "session_id, seq, id" : "session_id, id";
  for (const row of source.prepare(`SELECT * FROM messages ORDER BY ${order}`).all() as Row[]) {
    const sessionOld = text(row.session_id);
    if (!sessionIds.has(sessionOld)) continue;
    if (messageCols.has("excluded") && Number(row.excluded) === 1) {
      excluded++;
      continue;
    }
    const wasRedacted = messageCols.has("redacted") && Number(row.redacted) === 1;
    const scrub = redactSecrets(text(row.text));
    // Previously redacted text is never carried over, even if the old row still holds it.
    const finalText = wasRedacted ? REDACTED : scrub.text;
    const isRedacted = wasRedacted || scrub.redacted;
    if (isRedacted) redacted++;
    const ord = messages.filter((m) => m.sessionOld === sessionOld).length;
    messages.push({
      sessionOld,
      ord,
      role: messageCols.has("role") ? text(row.role) : "unknown",
      text: finalText,
      redacted: isRedacted,
    });
  }
  const report: ImportReport = {
    fingerprint,
    importerVersion: IMPORTER_VERSION,
    sourceSchema: "legacy-v1",
    counts: {
      projects: projects.length,
      sections: sections.length,
      sessions: sessions.length,
      messages: messages.length,
      excludedMessages: excluded,
      redactedMessages: redacted,
      flattenedSections: flattened,
    },
    conflicts,
    unknownProjectMappedToUnassigned: unknownMapped,
    missingAttachments: 0,
    estimatedBytes: sourceBytes * 2,
  };
  return { report, projects, sections, sessions, messages };
};

export type ImportOptions = {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly mode: "preview" | "apply";
  /** Required to import a changed file whose lineage already has an applied run. */
  readonly decision?: "new_run";
  readonly now?: () => number;
};

const runLegacyImportInner = (options: ImportOptions): ImportResult => {
  const fingerprintBefore = sha256File(options.sourcePath);
  const sourceBytes = NodeFS.statSync(options.sourcePath).size;
  const source = openSource(options.sourcePath);
  const target = new NodeSqlite.DatabaseSync(options.targetPath);
  try {
    target.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
    const missing = checkSchema(source);
    if (missing.length) return { status: "unsupported_schema", missing };
    const existing = target
      .prepare(
        "SELECT id, report_json FROM sh_import_runs WHERE fingerprint = ? AND importer_version = ? AND state = 'APPLIED'",
      )
      .get(fingerprintBefore, IMPORTER_VERSION) as Row | undefined;
    if (existing && options.mode === "apply") {
      return {
        status: "replayed",
        runId: text(existing.id),
        report: JSON.parse(text(existing.report_json)) as ImportReport,
      };
    }
    const plan = buildPlan(source, target, fingerprintBefore, sourceBytes);
    if (options.mode === "preview") return { status: "preview", report: plan.report };

    // A changed file (new fingerprint) after a previous applied run needs an explicit decision.
    const previous = target
      .prepare(
        "SELECT id FROM sh_import_runs WHERE state = 'APPLIED' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as Row | undefined;
    if (previous && options.decision !== "new_run") {
      return {
        status: "needs_decision",
        previousRunId: text(previous.id),
        fingerprint: fingerprintBefore,
      };
    }

    const runId = newId(fingerprintBefore, "run", String(IMPORTER_VERSION));
    const now = (options.now ?? Date.now)();
    target.exec("BEGIN IMMEDIATE");
    try {
      target
        .prepare(
          "INSERT INTO sh_import_runs(id,fingerprint,importer_version,state,report_json,created_at) VALUES (?,?,?, 'STAGED', ?, ?)",
        )
        .run(runId, fingerprintBefore, IMPORTER_VERSION, JSON.stringify(plan.report), now);
      const map = target.prepare(
        "INSERT INTO sh_import_map(run_id,kind,old_id,new_id) VALUES (?,?,?,?)",
      );
      const projectMap = new Map<string, string>();
      for (const p of plan.projects) {
        projectMap.set(p.oldId, p.newId);
        if (!p.isUnassigned) {
          target
            .prepare("INSERT INTO sh_projects(id,name,normalized_name) VALUES (?,?,?)")
            .run(p.newId, p.name, normalizeName(p.name));
        }
        map.run(runId, "project", p.oldId, p.newId);
      }
      const sectionMap = new Map<string, string>();
      for (const s of plan.sections) {
        sectionMap.set(s.oldId, s.newId);
        target
          .prepare(
            "INSERT INTO sh_sections(id,project_id,parent_id,name,normalized_name,depth) VALUES (?,?,?,?,?,?)",
          )
          .run(
            s.newId,
            projectMap.get(s.projectOld)!,
            s.parentOld ? sectionMap.get(s.parentOld)! : null,
            s.name,
            normalizeName(s.name),
            s.depth,
          );
        map.run(runId, "section", s.oldId, s.newId);
      }
      const sessionMap = new Map<string, string>();
      for (const s of plan.sessions) {
        sessionMap.set(s.oldId, s.newId);
        target
          .prepare(
            "INSERT INTO sh_archive_sessions(id,run_id,project_id,section_id,mode,title,source_old_id) VALUES (?,?,?,?,?,?,?)",
          )
          .run(
            s.newId,
            runId,
            projectMap.get(s.projectOld)!,
            s.sectionOld ? sectionMap.get(s.sectionOld)! : null,
            s.mode,
            redactSecrets(s.title).text,
            s.oldId,
          );
        map.run(runId, "session", s.oldId, s.newId);
      }
      const insertMessage = target.prepare(
        "INSERT INTO sh_archive_messages(archive_session_id,ord,role,text,redacted) VALUES (?,?,?,?,?)",
      );
      for (const m of plan.messages) {
        insertMessage.run(sessionMap.get(m.sessionOld)!, m.ord, m.role, m.text, m.redacted ? 1 : 0);
      }
      target
        .prepare("UPDATE sh_import_runs SET state='APPLIED', applied_at=? WHERE id=?")
        .run(now, runId);
      target.exec("COMMIT");
    } catch (error) {
      target.exec("ROLLBACK");
      throw error;
    }
    return { status: "applied", runId, report: plan.report };
  } finally {
    source.close();
    target.close();
  }
};

export const runLegacyImport = (options: ImportOptions): ImportResult => {
  const before = sha256File(options.sourcePath);
  const result = runLegacyImportInner(options);
  // Source must be byte-identical afterwards; fail loudly otherwise.
  if (sha256File(options.sourcePath) !== before) {
    throw new Error("Legacy import source changed during import.");
  }
  return result;
};

export const readArchive = (targetPath: string, archiveSessionId: string) => {
  const db = new NodeSqlite.DatabaseSync(targetPath, { readOnly: true });
  try {
    const session = db
      .prepare("SELECT * FROM sh_archive_sessions WHERE id = ?")
      .get(archiveSessionId) as Row | undefined;
    if (!session) return null;
    const messages = db
      .prepare(
        "SELECT ord, role, text, redacted FROM sh_archive_messages WHERE archive_session_id = ? ORDER BY ord",
      )
      .all(archiveSessionId) as Row[];
    return { session, messages };
  } finally {
    db.close();
  }
};

/**
 * "Continue in T3": creates a new unbound Session with visible lineage and returns a handoff text.
 * No native resume of the old agent session is claimed; the archive itself stays unchanged.
 */
export const continueArchiveSession = (targetPath: string, archiveSessionId: string) => {
  const db = new NodeSqlite.DatabaseSync(targetPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const archive = db
      .prepare("SELECT * FROM sh_archive_sessions WHERE id = ?")
      .get(archiveSessionId) as Row | undefined;
    if (!archive) return { status: "not_found" as const };
    if (archive.continued_session_id) {
      return {
        status: "already_continued" as const,
        sessionId: text(archive.continued_session_id),
      };
    }
    const sessionId = newId(archiveSessionId, "continuation", "1");
    const messages = db
      .prepare(
        "SELECT role, text FROM sh_archive_messages WHERE archive_session_id = ? ORDER BY ord",
      )
      .all(archiveSessionId) as Row[];
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO sh_sessions(id,project_id,section_id,mode) VALUES (?,?,?,?)").run(
        sessionId,
        text(archive.project_id),
        archive.section_id == null ? null : text(archive.section_id),
        text(archive.mode),
      );
      db.prepare("UPDATE sh_archive_sessions SET continued_session_id=? WHERE id=?").run(
        sessionId,
        archiveSessionId,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const handoff =
      `Continuing from archived session "${text(archive.title)}" (imported, read-only). ` +
      `This is a new thread; the previous agent session is not resumed.\n\n` +
      messages.map((m) => `${text(m.role)}: ${text(m.text)}`).join("\n");
    return { status: "created" as const, sessionId, handoff };
  } finally {
    db.close();
  }
};
