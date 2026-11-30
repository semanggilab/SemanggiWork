// @effect-diagnostics nodeBuiltinImport:off globalDate:off extendsNativeError:off
// T3-SH-063: Semanggi identity/feed, bundled-worker verification, compatibility check, and an update coordinator
// that covers BOTH databases: backup -> trial -> commit. Failure before commit restores both snapshots; after commit
// the data is never rolled back automatically (forward fix). A durable marker makes every step crash-recoverable.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createBackup, verifyBackup, type BackupManifest } from "./semanggiBackup.ts";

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

const writeMarker = (profileDir: string, marker: Marker) => {
  const tmp = `${markerPath(profileDir)}.tmp`;
  NodeFS.mkdirSync(profileDir, { recursive: true });
  NodeFS.writeFileSync(tmp, JSON.stringify(marker));
  NodeFS.renameSync(tmp, markerPath(profileDir));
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
    )
  ) {
    throw new Error("invalid update marker");
  }
  return marker as Marker;
};

export class SimulatedCrash extends Error {}

/** Restores both snapshots over the live stores. Only valid before commit. */
const restoreSnapshots = (
  backupDir: string,
  input: Pick<UpdateInput, "domainDbPath" | "nativeDbPath">,
) => {
  for (const [file, live] of [
    ["semanggi.sqlite", input.domainDbPath],
    ["native.sqlite", input.nativeDbPath],
  ] as const) {
    for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(`${live}${suffix}`, { force: true });
    const tmp = `${live}.restore-tmp`;
    NodeFS.copyFileSync(NodePath.join(backupDir, file), tmp);
    NodeFS.renameSync(tmp, live);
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
  },
): { readonly status: "skipped" | "prepared" | "failed"; readonly reason?: string } => {
  let prior: Marker | null;
  try {
    prior = readMarker(paths.runtimeDir);
  } catch {
    return { status: "failed", reason: "invalid_update_marker" };
  }
  if (prior && prior.state !== "ROLLED_BACK" && prior.state !== "COMMITTED")
    return { status: "failed", reason: "update_recovery_required" };
  const live = stores(paths);
  if (!NodeFS.existsSync(live.domainDbPath) || !NodeFS.existsSync(live.nativeDbPath))
    return { status: "skipped" };
  const stamp = (input.now ?? (() => new Date()))();
  const backupDir = NodePath.join(
    paths.backupRoot,
    `pre-update-${stamp.getTime()}-${input.toVersion}`,
  );
  writeMarker(paths.runtimeDir, {
    state: "PREPARED",
    backupDir,
    fromVersion: input.build.semanggi,
    toVersion: input.toVersion,
    updatedAt: stamp.toISOString(),
  });
  try {
    const result = createBackup({
      ...live,
      destination: backupDir,
      build: input.build,
      ...(input.now ? { now: input.now } : {}),
    });
    if (result.status !== "complete") {
      writeMarker(paths.runtimeDir, {
        state: "ROLLED_BACK",
        backupDir,
        fromVersion: input.build.semanggi,
        toVersion: input.toVersion,
        updatedAt: stamp.toISOString(),
      });
      return { status: "failed", reason: `backup_${result.reason}` };
    }
  } catch (error) {
    writeMarker(paths.runtimeDir, {
      state: "ROLLED_BACK",
      backupDir,
      fromVersion: input.build.semanggi,
      toVersion: input.toVersion,
      updatedAt: stamp.toISOString(),
    });
    return { status: "failed", reason: error instanceof Error ? error.message : "backup_failed" };
  }
  writeMarker(paths.runtimeDir, {
    state: "BACKED_UP",
    backupDir,
    fromVersion: input.build.semanggi,
    toVersion: input.toVersion,
    updatedAt: stamp.toISOString(),
  });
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
  },
): BootOutcome => {
  let marker: Marker | null;
  try {
    marker = readMarker(paths.runtimeDir);
  } catch {
    return { action: "needs_operator", reason: "invalid_update_marker" };
  }
  if (!marker || marker.state === "ROLLED_BACK" || marker.state === "COMMITTED")
    return { action: "none" };
  const at = (input.now ?? (() => new Date()))().toISOString();
  if (marker.state === "PREPARED") {
    writeMarker(paths.runtimeDir, { ...marker, state: "ROLLED_BACK", updatedAt: at });
    return { action: "none" };
  }
  if (marker.state === "BACKED_UP" && input.appVersion === marker.fromVersion) {
    // The install never happened; data may have changed since, so it is not restored.
    writeMarker(paths.runtimeDir, { ...marker, state: "ROLLED_BACK", updatedAt: at });
    return { action: "none" };
  }
  if (marker.state === "BACKED_UP" && input.appVersion === marker.toVersion) {
    writeMarker(paths.runtimeDir, { ...marker, state: "TRIALING", updatedAt: at });
    return { action: "trial_started" };
  }
  if (
    marker.state === "TRIALING" &&
    (input.appVersion === marker.toVersion || input.appVersion === marker.fromVersion)
  ) {
    const verified = verifyBackup(marker.backupDir, input.supportedDomainVersion);
    if (!verified.ok)
      return { action: "needs_operator", reason: `backup_unverified:${verified.reason}` };
    restoreSnapshots(marker.backupDir, stores(paths));
    writeMarker(paths.runtimeDir, { ...marker, state: "ROLLED_BACK", updatedAt: at });
    return {
      action: "restored",
      reason:
        input.appVersion === marker.toVersion
          ? "trial_never_committed"
          : "previous_build_reinstalled",
    };
  }
  return { action: "needs_operator", reason: "unexpected_version_for_marker" };
};

/** Called when the primary backend reports ready: the trial succeeded, the update is committed. */
export const commitDesktopBoot = (paths: DesktopUpdatePaths, now?: () => Date): boolean => {
  const marker = readMarker(paths.runtimeDir);
  if (!marker || marker.state !== "TRIALING") return false;
  writeMarker(paths.runtimeDir, {
    ...marker,
    state: "COMMITTED",
    updatedAt: (now ?? (() => new Date()))().toISOString(),
  });
  return true;
};
