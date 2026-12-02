// @effect-diagnostics nodeBuiltinImport:off globalDate:off extendsNativeError:off
// T3-SH-063: Semanggi identity/feed, bundled-worker verification, compatibility check, and an update coordinator
// that covers BOTH databases: backup -> trial -> commit. Failure before commit restores both snapshots; after commit
// the data is never rolled back automatically (forward fix). Recovery remains fail-closed on invalid state.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "./HostProcess.ts";
import { createBackup, verifyBackup, type BackupManifest } from "./semanggiBackup.ts";
import { decryptBackup, encryptBackup } from "./semanggiBackupEncryption.ts";

/** Highest domain schema this build migrates to; a server test keeps it equal to Storage.ts. */
export const CURRENT_DOMAIN_SCHEMA_VERSION = 26;

export const SEMANGGI_IDENTITY = {
  appId: "id.semanggi.hub",
  productName: "Semanggi Hub",
  dataNamespace: "SemanggiHub",
  updateFeedHost: "releases.semanggi.example",
} as const;

/** Upstream T3 hosts whose binaries would remove the Semanggi extensions; never valid as our update feed. */
const UPSTREAM_FEED_HOSTS = ["t3.codes", "github.com/pingdotgg"];

export type ReleaseManifest = {
  readonly stageSchemaVersion: 2;
  readonly semanggiVersion: string;
  readonly t3Tag: string;
  readonly t3Commit: string;
  readonly productCommit: string;
  readonly domainSchemaVersion: number;
  readonly workerProtocol: number;
  readonly modelDigest: string;
  readonly target: { readonly os: string; readonly arch: string };
  readonly artifactSha256: string;
  readonly workerSha256: string;
  readonly coreSha256: string;
  readonly signing: "signed" | "unsigned";
  readonly feedUrl: string;
};

export type Compatibility =
  | { readonly ok: true; readonly migration: "none" | "forward" }
  | { readonly ok: false; readonly reason: string };

export const checkCompatibility = (
  current: {
    readonly domainSchemaVersion: number;
    readonly workerProtocol: number;
    readonly target: ReleaseManifest["target"];
  },
  candidate: ReleaseManifest,
): Compatibility => {
  if (candidate.stageSchemaVersion !== 2)
    return { ok: false, reason: "unsupported_manifest_version" };
  let host = "";
  try {
    host = new URL(candidate.feedUrl).host;
  } catch {
    return { ok: false, reason: "feed_url_invalid" };
  }
  if (
    UPSTREAM_FEED_HOSTS.some((h) => `${host}${new URL(candidate.feedUrl).pathname}`.startsWith(h))
  ) {
    return { ok: false, reason: "upstream_feed_not_allowed" };
  }
  if (host !== SEMANGGI_IDENTITY.updateFeedHost)
    return { ok: false, reason: "feed_host_not_semanggi" };
  if (candidate.target.os !== current.target.os || candidate.target.arch !== current.target.arch) {
    return { ok: false, reason: "target_mismatch" };
  }
  if (candidate.domainSchemaVersion < current.domainSchemaVersion)
    return { ok: false, reason: "schema_downgrade" };
  if (candidate.workerProtocol !== current.workerProtocol)
    return { ok: false, reason: "worker_protocol_mismatch" };
  return {
    ok: true,
    migration: candidate.domainSchemaVersion > current.domainSchemaVersion ? "forward" : "none",
  };
};

const sha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

export const verifyBundle = (
  input: {
    readonly artifactPath: string;
    readonly workerPath: string;
    readonly corePath: string;
    readonly modelManifestPath: string;
  },
  manifest: ReleaseManifest,
) => {
  if (manifest.stageSchemaVersion !== 2)
    return { ok: false as const, reason: "unsupported_manifest_version" };
  if (
    !NodeFS.existsSync(input.artifactPath) ||
    sha256(input.artifactPath) !== manifest.artifactSha256
  ) {
    return { ok: false as const, reason: "artifact_hash_mismatch" };
  }
  if (!NodeFS.existsSync(input.workerPath) || sha256(input.workerPath) !== manifest.workerSha256) {
    return { ok: false as const, reason: "worker_hash_mismatch" };
  }
  if (!NodeFS.existsSync(input.corePath) || sha256(input.corePath) !== manifest.coreSha256) {
    return { ok: false as const, reason: "core_hash_mismatch" };
  }
  if (
    !NodeFS.existsSync(input.modelManifestPath) ||
    sha256(input.modelManifestPath) !== manifest.modelDigest
  ) {
    return { ok: false as const, reason: "model_hash_mismatch" };
  }
  return { ok: true as const };
};

export type UpdateState = "PREPARED" | "BACKED_UP" | "TRIALING" | "COMMITTED" | "ROLLED_BACK";

type Marker = {
  readonly state: UpdateState;
  readonly backupDir: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly updatedAt: string;
  readonly encryption?: "aes-256-gcm-v1";
  readonly wrappedBackupKey?: string;
  readonly workspaceId?: string;
  readonly workspaceTag?: string;
  readonly authentication?: string;
};

export type UpdateInput = {
  readonly profileDir: string;
  readonly domainDbPath: string;
  readonly nativeDbPath: string;
  readonly attachmentsDir: string;
  readonly backupRoot: string;
  readonly current: {
    readonly build: BackupManifest["build"];
    readonly domainSchemaVersion: number;
    readonly workerProtocol: number;
    readonly target: ReleaseManifest["target"];
  };
  readonly candidate: ReleaseManifest;
  readonly hooks: {
    readonly stopWriters: () => Promise<void>;
    /** Applies the candidate's migrations to the live stores (trial) and returns when migrated. */
    readonly trialMigrate: () => Promise<void>;
    /** Backend + domain readiness of the candidate; false or a throw fails the trial. */
    readonly readiness: () => Promise<boolean>;
    readonly swapRuntime: () => Promise<void>;
    readonly restoreRuntime: () => Promise<void>;
    readonly resumeWriters: () => Promise<void>;
  };
  /** Test hook: throw right after the marker for this state is durable (simulates a process crash). */
  readonly crashAfter?: UpdateState;
  readonly now?: () => Date;
};

export type UpdateResult =
  | { readonly status: "committed"; readonly backupDir: string }
  | { readonly status: "rolled_back"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string };

const markerPath = (profileDir: string) => NodePath.join(profileDir, "update-state.json");
const safeVersion = (version: string) => /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(version);

const syncDirectory = (path: string) => {
  if (HostProcess.Platform.defaultValue() === "win32") return;
  const fd = NodeFS.openSync(path, "r");
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const writeMarker = (profileDir: string, marker: Marker) => {
  NodeFS.mkdirSync(profileDir, { recursive: true });
  syncDirectory(NodePath.dirname(profileDir));
  const tmp = NodePath.join(
    profileDir,
    `.update-state-${NodeCrypto.randomBytes(16).toString("hex")}.tmp`,
  );
  const fd = NodeFS.openSync(tmp, "wx", 0o600);
  try {
    try {
      NodeFS.writeFileSync(fd, JSON.stringify(marker));
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(tmp, markerPath(profileDir));
    syncDirectory(profileDir);
  } finally {
    NodeFS.rmSync(tmp, { force: true });
  }
};

export const readMarker = (profileDir: string): Marker | null => {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(markerPath(profileDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid update marker");
  const marker = value as Record<string, unknown>;
  if (
    !["PREPARED", "BACKED_UP", "TRIALING", "COMMITTED", "ROLLED_BACK"].includes(
      String(marker.state),
    ) ||
    [marker.backupDir, marker.fromVersion, marker.toVersion, marker.updatedAt].some(
      (v) => typeof v !== "string" || v.length === 0,
    ) ||
    (marker.encryption !== undefined &&
      (marker.encryption !== "aes-256-gcm-v1" ||
        typeof marker.wrappedBackupKey !== "string" ||
        marker.wrappedBackupKey.length === 0)) ||
    (marker.encryption === undefined && marker.wrappedBackupKey !== undefined) ||
    (marker.authentication !== undefined &&
      (marker.encryption !== "aes-256-gcm-v1" ||
        typeof marker.authentication !== "string" ||
        !/^[a-f0-9]{64}$/.test(marker.authentication))) ||
    ((marker.workspaceId !== undefined || marker.workspaceTag !== undefined) &&
      (marker.encryption !== "aes-256-gcm-v1" ||
        typeof marker.workspaceId !== "string" ||
        !/^[a-f0-9]{32}$/.test(marker.workspaceId) ||
        typeof marker.workspaceTag !== "string" ||
        !/^[a-f0-9]{64}$/.test(marker.workspaceTag)))
  ) {
    throw new Error("invalid update marker");
  }
  return marker as Marker;
};

const workspacePath = (runtimeDir: string, id: string) =>
  NodePath.join(runtimeDir, `update-work-${id}`);
const workspaceTag = (
  key: Uint8Array,
  marker: Pick<Marker, "backupDir" | "fromVersion" | "toVersion" | "workspaceId">,
) =>
  NodeCrypto.createHmac("sha256", key)
    .update(
      JSON.stringify([
        "semanggi-update-work-v1",
        marker.workspaceId,
        marker.backupDir,
        marker.fromVersion,
        marker.toVersion,
      ]),
    )
    .digest("hex");

const markerMac = (marker: Marker, key: Uint8Array) =>
  NodeCrypto.createHmac("sha256", key)
    .update(
      JSON.stringify([
        "semanggi-update-marker-v1",
        marker.state,
        marker.backupDir,
        marker.fromVersion,
        marker.toVersion,
        marker.updatedAt,
        marker.encryption,
        marker.wrappedBackupKey,
        marker.workspaceId,
        marker.workspaceTag,
      ]),
    )
    .digest("hex");

const signMarker = (marker: Marker, key?: Uint8Array): Marker => {
  if (!marker.encryption) return marker;
  if (!key || key.byteLength !== 32) throw new Error("backup_key_unavailable");
  return { ...marker, authentication: markerMac(marker, key) };
};

const withMarkerKey = <T>(
  marker: Marker,
  unwrap: ((wrapped: string) => Uint8Array) | undefined,
  body: (key: Uint8Array) => T,
): T => {
  if (!unwrap || !marker.wrappedBackupKey || !marker.authentication)
    throw new Error("marker_authentication_unavailable");
  const key = unwrap(marker.wrappedBackupKey);
  try {
    if (
      key.byteLength !== 32 ||
      !NodeCrypto.timingSafeEqual(
        Buffer.from(markerMac(marker, key), "hex"),
        Buffer.from(marker.authentication, "hex"),
      )
    )
      throw new Error("marker_authentication_failed");
    return body(key);
  } finally {
    key.fill(0);
  }
};

const updateDesktopMarker = (
  runtimeDir: string,
  original: Marker,
  next: Marker,
  unwrap?: (wrapped: string) => Uint8Array,
) => {
  if (original.encryption)
    withMarkerKey(original, unwrap, (key) => writeMarker(runtimeDir, signMarker(next, key)));
  else writeMarker(runtimeDir, next);
};

const cleanupTrackedWorkspace = (
  runtimeDir: string,
  marker: Marker,
  unwrap?: (wrapped: string) => Uint8Array,
) => {
  if (!marker.workspaceId || !marker.workspaceTag) return;
  const dir = workspacePath(runtimeDir, marker.workspaceId);
  let metadata: NodeFS.Stats;
  try {
    metadata = NodeFS.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!metadata.isDirectory() || !unwrap || !marker.wrappedBackupKey)
    throw new Error("workspace_cleanup_unavailable");
  const key = unwrap(marker.wrappedBackupKey);
  try {
    if (
      key.byteLength !== 32 ||
      !NodeCrypto.timingSafeEqual(
        Buffer.from(workspaceTag(key, marker), "hex"),
        Buffer.from(marker.workspaceTag, "hex"),
      )
    )
      throw new Error("workspace_authentication_failed");
    NodeFS.rmSync(dir, { recursive: true });
  } finally {
    key.fill(0);
  }
};

export class SimulatedCrash extends Error {}

/** Restores both snapshots over the live stores. Only valid before commit. */
const restoreSnapshots = (
  backupDir: string,
  input: Pick<UpdateInput, "domainDbPath" | "nativeDbPath">,
  workspace?: string,
) => {
  const databases = [
    ["semanggi.sqlite", input.domainDbPath],
    ["native.sqlite", input.nativeDbPath],
  ] as const;
  const stage = workspace
    ? NodePath.join(workspace, "staged-databases")
    : NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(input.domainDbPath), ".semanggi-restore-"));
  if (workspace) NodeFS.mkdirSync(stage, { mode: 0o700 });
  try {
    const device = NodeFS.statSync(stage).dev;
    for (const [, live] of databases) {
      if (NodeFS.statSync(NodePath.dirname(live)).dev !== device)
        throw new Error("restore_cross_device");
    }
    for (const [file] of databases) {
      const staged = NodePath.join(stage, file);
      NodeFS.copyFileSync(NodePath.join(backupDir, file), staged, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(staged, 0o600);
      const fd = NodeFS.openSync(staged, "r");
      try {
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
    }
    syncDirectory(stage);
    for (const [file, live] of databases) {
      for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(`${live}${suffix}`, { force: true });
      NodeFS.renameSync(NodePath.join(stage, file), live);
      syncDirectory(NodePath.dirname(live));
      syncDirectory(stage);
    }
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
};

const rollback = async (
  input: UpdateInput,
  marker: Marker,
  reason: string,
): Promise<UpdateResult> => {
  const verified = verifyBackup(marker.backupDir, input.candidate.domainSchemaVersion);
  if (!verified.ok) {
    // Never guess: keep the marker so the failure is visible and nothing is overwritten with an unverified copy.
    return { status: "refused", reason: `rollback_backup_unverified:${verified.reason}` };
  }
  await input.hooks.restoreRuntime();
  restoreSnapshots(marker.backupDir, input);
  writeMarker(input.profileDir, {
    ...marker,
    state: "ROLLED_BACK",
    updatedAt: (input.now ?? (() => new Date()))().toISOString(),
  });
  await input.hooks.resumeWriters();
  return { status: "rolled_back", reason };
};

export const runUpdate = async (input: UpdateInput): Promise<UpdateResult> => {
  if (!safeVersion(input.candidate.semanggiVersion))
    return { status: "refused", reason: "invalid_version" };
  const compat = checkCompatibility(input.current, input.candidate);
  if (!compat.ok) return { status: "refused", reason: compat.reason };
  const stamp = (input.now ?? (() => new Date()))();
  const backupDir = NodePath.join(
    input.backupRoot,
    `pre-update-${stamp.getTime()}-${input.candidate.semanggiVersion}`,
  );
  const base = {
    backupDir,
    fromVersion: input.current.build.semanggi,
    toVersion: input.candidate.semanggiVersion,
  };
  const mark = (state: UpdateState): Marker => {
    const marker = { ...base, state, updatedAt: (input.now ?? (() => new Date()))().toISOString() };
    writeMarker(input.profileDir, marker);
    if (input.crashAfter === state) throw new SimulatedCrash(`crash after ${state}`);
    return marker;
  };
  let marker = mark("PREPARED");
  await input.hooks.stopWriters();
  const backup = createBackup({
    domainDbPath: input.domainDbPath,
    nativeDbPath: input.nativeDbPath,
    attachmentsDir: input.attachmentsDir,
    destination: backupDir,
    build: input.current.build,
  });
  if (backup.status !== "complete") {
    await input.hooks.resumeWriters();
    return { status: "refused", reason: `backup_${backup.reason}` };
  }
  marker = mark("BACKED_UP");
  marker = mark("TRIALING");
  try {
    await input.hooks.swapRuntime();
    await input.hooks.trialMigrate();
    if (!(await input.hooks.readiness())) throw new Error("readiness_failed");
  } catch (error) {
    return rollback(input, marker, error instanceof Error ? error.message : "trial_failed");
  }
  // Commit point: from here on, new data may exist and snapshots are never restored automatically.
  mark("COMMITTED");
  await input.hooks.resumeWriters();
  return { status: "committed", backupDir };
};

export type RecoveryOutcome =
  | { readonly action: "none" }
  | { readonly action: "rolled_back"; readonly from: UpdateState }
  | { readonly action: "forward_only"; readonly note: string }
  | { readonly action: "needs_operator"; readonly reason: string };

/** Startup recovery after an interrupted update, driven by the durable marker. */
export const recoverUpdate = async (
  input: Pick<UpdateInput, "profileDir" | "domainDbPath" | "nativeDbPath" | "hooks" | "now"> & {
    readonly supportedDomainVersion: number;
  },
): Promise<RecoveryOutcome> => {
  let marker: Marker | null;
  try {
    marker = readMarker(input.profileDir);
  } catch {
    return { action: "needs_operator", reason: "invalid_update_marker" };
  }
  if (marker?.encryption)
    return { action: "needs_operator", reason: "encrypted_marker_requires_desktop_recovery" };
  if (!marker || marker.state === "ROLLED_BACK") return { action: "none" };
  if (marker.state === "COMMITTED") {
    await input.hooks.resumeWriters();
    return {
      action: "forward_only",
      note: "Update was committed; data is not restored automatically. Use a forward fix or the documented recovery procedure.",
    };
  }
  const verified = verifyBackup(marker.backupDir, input.supportedDomainVersion);
  if (marker.state === "PREPARED" && !verified.ok) {
    // The crash happened before the backup was complete: nothing was changed yet.
    writeMarker(input.profileDir, {
      ...marker,
      state: "ROLLED_BACK",
      updatedAt: (input.now ?? (() => new Date()))().toISOString(),
    });
    await input.hooks.resumeWriters();
    return { action: "rolled_back", from: "PREPARED" };
  }
  if (!verified.ok)
    return { action: "needs_operator", reason: `backup_unverified:${verified.reason}` };
  await input.hooks.restoreRuntime();
  restoreSnapshots(marker.backupDir, input);
  writeMarker(input.profileDir, {
    ...marker,
    state: "ROLLED_BACK",
    updatedAt: (input.now ?? (() => new Date()))().toISOString(),
  });
  await input.hooks.resumeWriters();
  return { action: "rolled_back", from: marker.state };
};

export type DesktopUpdatePaths = {
  /** Directory holding the update marker (survives the install). */
  readonly runtimeDir: string;
  /** Directory holding semanggi.sqlite, statev2.sqlite and attachments/. */
  readonly stateDir: string;
  readonly backupRoot: string;
};

const stores = (paths: DesktopUpdatePaths) => ({
  domainDbPath: NodePath.join(paths.stateDir, "semanggi.sqlite"),
  nativeDbPath: NodePath.join(paths.stateDir, "statev2.sqlite"),
  attachmentsDir: NodePath.join(paths.stateDir, "attachments"),
});

const KEEP_PRE_UPDATE_BACKUPS = 2;

/** Called after backends are stopped and before quitAndInstall. `failed` means the install must not proceed. */
export const prepareDesktopInstall = (
  paths: DesktopUpdatePaths,
  input: {
    readonly build: BackupManifest["build"];
    readonly toVersion: string;
    readonly now?: () => Date;
    readonly encryption?: () => { readonly key: Uint8Array; readonly wrappedKey: string };
    readonly unwrapBackupKey?: (wrapped: string) => Uint8Array;
    readonly requireAuthenticatedMarker?: boolean;
  },
): { readonly status: "skipped" | "prepared" | "failed"; readonly reason?: string } => {
  if (!safeVersion(input.toVersion)) return { status: "failed", reason: "invalid_version" };
  let prior: Marker | null;
  try {
    prior = readMarker(paths.runtimeDir);
  } catch {
    return { status: "failed", reason: "invalid_update_marker" };
  }
  if (prior) {
    try {
      if (prior.encryption) withMarkerKey(prior, input.unwrapBackupKey, () => undefined);
      else if (input.requireAuthenticatedMarker) throw new Error("legacy_marker");
    } catch {
      return { status: "failed", reason: "marker_authentication_failed" };
    }
  }
  if (prior && prior.state !== "ROLLED_BACK" && prior.state !== "COMMITTED")
    return { status: "failed", reason: "update_recovery_required" };
  if (prior?.workspaceId) {
    try {
      NodeFS.lstatSync(workspacePath(paths.runtimeDir, prior.workspaceId));
      return { status: "failed", reason: "update_recovery_required" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const live = stores(paths);
  if (!NodeFS.existsSync(live.domainDbPath) || !NodeFS.existsSync(live.nativeDbPath))
    return { status: "skipped" };
  const stamp = (input.now ?? (() => new Date()))();
  const backupDir = NodePath.join(
    paths.backupRoot,
    `pre-update-${stamp.getTime()}-${input.toVersion}`,
  );
  let encryption: ReturnType<NonNullable<typeof input.encryption>> | undefined;
  try {
    encryption = input.encryption?.();
    if (encryption && (encryption.key.byteLength !== 32 || !encryption.wrappedKey))
      throw new Error("backup_key_invalid");
  } catch {
    encryption?.key.fill(0);
    return { status: "failed", reason: "backup_key_unavailable" };
  }
  let workspace: string | undefined;
  let workspaceFields: Pick<Marker, "workspaceId" | "workspaceTag"> = {};
  if (encryption) {
    const workspaceId = NodeCrypto.randomBytes(16).toString("hex");
    workspace = workspacePath(paths.runtimeDir, workspaceId);
    NodeFS.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(workspace, { mode: 0o700 });
    workspaceFields = {
      workspaceId,
      workspaceTag: workspaceTag(encryption.key, {
        workspaceId,
        backupDir,
        fromVersion: input.build.semanggi,
        toVersion: input.toVersion,
      }),
    };
  }
  const encryptionMarker = encryption
    ? {
        encryption: "aes-256-gcm-v1" as const,
        wrappedBackupKey: encryption.wrappedKey,
        ...workspaceFields,
      }
    : {};
  try {
    writeMarker(
      paths.runtimeDir,
      signMarker(
        {
          state: "PREPARED",
          backupDir,
          fromVersion: input.build.semanggi,
          toVersion: input.toVersion,
          updatedAt: stamp.toISOString(),
          ...encryptionMarker,
        },
        encryption?.key,
      ),
    );
  } catch (error) {
    if (workspace) NodeFS.rmSync(workspace, { recursive: true });
    encryption?.key.fill(0);
    throw error;
  }
  const plainDir = workspace ? NodePath.join(workspace, "snapshot") : backupDir;
  try {
    const result = createBackup({
      ...live,
      destination: plainDir,
      build: input.build,
      ...(input.now ? { now: input.now } : {}),
    });
    if (result.status !== "complete") {
      writeMarker(
        paths.runtimeDir,
        signMarker(
          {
            state: "ROLLED_BACK",
            backupDir,
            fromVersion: input.build.semanggi,
            toVersion: input.toVersion,
            updatedAt: stamp.toISOString(),
            ...encryptionMarker,
          },
          encryption?.key,
        ),
      );
      return { status: "failed", reason: `backup_${result.reason}` };
    }
    if (encryption) {
      NodeFS.mkdirSync(paths.backupRoot, { recursive: true, mode: 0o700 });
      encryptBackup(plainDir, backupDir, encryption.key, CURRENT_DOMAIN_SCHEMA_VERSION);
    }
    writeMarker(
      paths.runtimeDir,
      signMarker(
        {
          state: "BACKED_UP",
          backupDir,
          fromVersion: input.build.semanggi,
          toVersion: input.toVersion,
          updatedAt: stamp.toISOString(),
          ...encryptionMarker,
        },
        encryption?.key,
      ),
    );
  } catch (error) {
    writeMarker(
      paths.runtimeDir,
      signMarker(
        {
          state: "ROLLED_BACK",
          backupDir,
          fromVersion: input.build.semanggi,
          toVersion: input.toVersion,
          updatedAt: stamp.toISOString(),
          ...encryptionMarker,
        },
        encryption?.key,
      ),
    );
    return { status: "failed", reason: error instanceof Error ? error.message : "backup_failed" };
  } finally {
    if (workspace) NodeFS.rmSync(workspace, { recursive: true });
    encryption?.key.fill(0);
  }
  // Keep the newest few; older pre-update sets are only disk cost once a later update is committed.
  const old = NodeFS.existsSync(paths.backupRoot)
    ? NodeFS.readdirSync(paths.backupRoot)
        .filter((n) => n.startsWith("pre-update-") && !n.includes(".incomplete"))
        .sort()
    : [];
  for (const name of old.slice(0, Math.max(0, old.length - KEEP_PRE_UPDATE_BACKUPS))) {
    NodeFS.rmSync(NodePath.join(paths.backupRoot, name), { recursive: true, force: true });
  }
  return { status: "prepared" };
};

export type BootOutcome =
  | { readonly action: "none" }
  | { readonly action: "trial_started" }
  | {
      readonly action: "restored";
      readonly reason: "trial_never_committed" | "previous_build_reinstalled";
    }
  | { readonly action: "needs_operator"; readonly reason: string };

/** Called at app start, before the backend opens the databases. */
export const beginDesktopBoot = (
  paths: DesktopUpdatePaths,
  input: {
    readonly appVersion: string;
    readonly supportedDomainVersion: number;
    readonly now?: () => Date;
    readonly unwrapBackupKey?: (wrapped: string) => Uint8Array;
    readonly requireAuthenticatedMarker?: boolean;
  },
): BootOutcome => {
  let marker: Marker | null;
  try {
    marker = readMarker(paths.runtimeDir);
  } catch {
    return { action: "needs_operator", reason: "invalid_update_marker" };
  }
  if (!marker) return { action: "none" };
  if (marker.encryption) {
    if (!input.unwrapBackupKey)
      return { action: "needs_operator", reason: "backup_key_unavailable" };
    try {
      withMarkerKey(marker, input.unwrapBackupKey, () => undefined);
    } catch {
      return { action: "needs_operator", reason: "marker_authentication_failed" };
    }
  } else if (input.requireAuthenticatedMarker) {
    return { action: "needs_operator", reason: "legacy_marker_requires_operator" };
  }
  try {
    cleanupTrackedWorkspace(paths.runtimeDir, marker, input.unwrapBackupKey);
  } catch {
    return { action: "needs_operator", reason: "workspace_cleanup_failed" };
  }
  if (marker.state === "ROLLED_BACK" || marker.state === "COMMITTED") return { action: "none" };
  const at = (input.now ?? (() => new Date()))().toISOString();
  if (marker.state === "PREPARED") {
    updateDesktopMarker(
      paths.runtimeDir,
      marker,
      { ...marker, state: "ROLLED_BACK", updatedAt: at },
      input.unwrapBackupKey,
    );
    return { action: "none" };
  }
  if (marker.state === "BACKED_UP" && input.appVersion === marker.fromVersion) {
    // The install never happened; data may have changed since, so it is not restored.
    updateDesktopMarker(
      paths.runtimeDir,
      marker,
      { ...marker, state: "ROLLED_BACK", updatedAt: at },
      input.unwrapBackupKey,
    );
    return { action: "none" };
  }
  if (marker.state === "BACKED_UP" && input.appVersion === marker.toVersion) {
    if (marker.encryption) {
      if (!input.unwrapBackupKey || !marker.wrappedBackupKey)
        return { action: "needs_operator", reason: "backup_key_unavailable" };
      let key: Uint8Array | undefined;
      let checked = false;
      let ownedWorkspace = false;
      const workspace = marker.workspaceId
        ? workspacePath(paths.runtimeDir, marker.workspaceId)
        : undefined;
      const plainDir = workspace
        ? NodePath.join(workspace, "check")
        : NodePath.join(
            paths.runtimeDir,
            `backup-check-${NodeCrypto.randomBytes(16).toString("hex")}`,
          );
      try {
        key = input.unwrapBackupKey(marker.wrappedBackupKey);
        if (workspace) {
          NodeFS.mkdirSync(workspace, { mode: 0o700 });
          ownedWorkspace = true;
        }
        decryptBackup(marker.backupDir, plainDir, key, input.supportedDomainVersion);
        checked = true;
      } catch {
        return { action: "needs_operator", reason: "backup_decryption_failed" };
      } finally {
        key?.fill(0);
        // decryptBackup creates this path exclusively and cleans it on error.
        if (ownedWorkspace) NodeFS.rmSync(workspace!, { recursive: true });
        else if (checked) NodeFS.rmSync(plainDir, { recursive: true, force: true });
      }
    }
    updateDesktopMarker(
      paths.runtimeDir,
      marker,
      { ...marker, state: "TRIALING", updatedAt: at },
      input.unwrapBackupKey,
    );
    return { action: "trial_started" };
  }
  if (
    marker.state === "TRIALING" &&
    (input.appVersion === marker.toVersion || input.appVersion === marker.fromVersion)
  ) {
    let plainDir: string | undefined;
    let key: Uint8Array | undefined;
    let ownedWorkspace = false;
    const workspace = marker.workspaceId
      ? workspacePath(paths.runtimeDir, marker.workspaceId)
      : undefined;
    try {
      if (marker.encryption) {
        if (!input.unwrapBackupKey || !marker.wrappedBackupKey)
          return { action: "needs_operator", reason: "backup_key_unavailable" };
        key = input.unwrapBackupKey(marker.wrappedBackupKey);
        NodeFS.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
        if (workspace) {
          NodeFS.mkdirSync(workspace, { mode: 0o700 });
          ownedWorkspace = true;
        }
        plainDir = workspace
          ? NodePath.join(workspace, "restore")
          : NodePath.join(
              paths.runtimeDir,
              `backup-restore-${NodeCrypto.randomBytes(16).toString("hex")}`,
            );
        decryptBackup(marker.backupDir, plainDir, key, input.supportedDomainVersion);
      }
    } catch {
      if (ownedWorkspace) NodeFS.rmSync(workspace!, { recursive: true });
      return { action: "needs_operator", reason: "backup_decryption_failed" };
    } finally {
      key?.fill(0);
    }
    const backup = plainDir ?? marker.backupDir;
    try {
      const verified = verifyBackup(backup, input.supportedDomainVersion);
      if (!verified.ok)
        return { action: "needs_operator", reason: `backup_unverified:${verified.reason}` };
      restoreSnapshots(backup, stores(paths), workspace);
      updateDesktopMarker(
        paths.runtimeDir,
        marker,
        { ...marker, state: "ROLLED_BACK", updatedAt: at },
        input.unwrapBackupKey,
      );
      return {
        action: "restored",
        reason:
          input.appVersion === marker.toVersion
            ? "trial_never_committed"
            : "previous_build_reinstalled",
      };
    } finally {
      if (ownedWorkspace) NodeFS.rmSync(workspace!, { recursive: true });
      else if (plainDir) NodeFS.rmSync(plainDir, { recursive: true, force: true });
    }
  }
  return { action: "needs_operator", reason: "unexpected_version_for_marker" };
};

/** Called when the primary backend reports ready: the trial succeeded, the update is committed. */
export const commitDesktopBoot = (
  paths: DesktopUpdatePaths,
  now?: () => Date,
  unwrapBackupKey?: (wrapped: string) => Uint8Array,
  requireAuthenticatedMarker = false,
): boolean => {
  const marker = readMarker(paths.runtimeDir);
  if (!marker || marker.state !== "TRIALING") return false;
  if (!marker.encryption && requireAuthenticatedMarker) return false;
  updateDesktopMarker(
    paths.runtimeDir,
    marker,
    {
      ...marker,
      state: "COMMITTED",
      updatedAt: (now ?? (() => new Date()))().toISOString(),
    },
    unwrapBackupKey,
  );
  return true;
};
