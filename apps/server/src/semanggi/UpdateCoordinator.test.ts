// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { layerFromPath } from "./Storage.ts";
import {
  beginDesktopBoot,
  commitDesktopBoot,
  CURRENT_DOMAIN_SCHEMA_VERSION,
  prepareDesktopInstall,
  checkCompatibility,
  readMarker,
  recoverUpdate,
  runUpdate,
  SEMANGGI_IDENTITY,
  SimulatedCrash,
  verifyBundle,
  type ReleaseManifest,
  type UpdateInput,
  type UpdateState,
} from "./UpdateCoordinator.ts";

const target = { os: "linux", arch: "x64" };
const BUILD = { semanggi: "0.1.0", t3Tag: "v0.1.7", t3Commit: "7f0f4f1722" };
const candidate: ReleaseManifest = {
  stageSchemaVersion: 2,
  semanggiVersion: "0.2.0",
  t3Tag: "v0.1.8",
  t3Commit: "abc",
  productCommit: "def",
  domainSchemaVersion: 27,
  workerProtocol: 1,
  modelDigest: "digest",
  target,
  artifactSha256: "",
  workerSha256: "",
  coreSha256: "",
  signing: "unsigned",
  feedUrl: `https://${SEMANGGI_IDENTITY.updateFeedHost}/feed`,
};

const query = (path: string, sqlText: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(sqlText).get() as { c: number }).c;
  } finally {
    db.close();
  }
};

const setup = (dir: string) =>
  Effect.gen(function* () {
    const domainDbPath = NodePath.join(dir, "live", "semanggi.sqlite");
    const nativeDbPath = NodePath.join(dir, "live", "statev2.sqlite");
    NodeFS.mkdirSync(NodePath.join(dir, "live", "attachments"), { recursive: true });
    yield* Effect.void.pipe(Effect.provide(layerFromPath(domainDbPath)));
    const native = new NodeSqlite.DatabaseSync(nativeDbPath);
    native.exec(
      "CREATE TABLE projection_threads(thread_id TEXT); INSERT INTO projection_threads VALUES ('t1')",
    );
    native.close();
    const events: string[] = [];
    // Candidate "migration": adds data to both stores, as a forward migration would.
    const migrate = () => {
      const d = new NodeSqlite.DatabaseSync(domainDbPath);
      d.exec("INSERT INTO sh_projects(id,name,normalized_name) VALUES ('new','New','new')");
      d.close();
      const n = new NodeSqlite.DatabaseSync(nativeDbPath);
      n.exec("INSERT INTO projection_threads VALUES ('t2')");
      n.close();
    };
    const base = (overrides: Partial<UpdateInput["hooks"]> = {}): UpdateInput => ({
      profileDir: NodePath.join(dir, "profile"),
      domainDbPath,
      nativeDbPath,
      attachmentsDir: NodePath.join(dir, "live", "attachments"),
      backupRoot: NodePath.join(dir, "backups"),
      current: { build: BUILD, domainSchemaVersion: 26, workerProtocol: 1, target },
      candidate,
      hooks: {
        stopWriters: async () => void events.push("stop"),
        trialMigrate: async () => migrate(),
        readiness: async () => true,
        swapRuntime: async () => void events.push("swap"),
        restoreRuntime: async () => void events.push("restoreRuntime"),
        resumeWriters: async () => void events.push("resume"),
        ...overrides,
      },
    });
    const counts = () => ({
      projects: query(domainDbPath, "SELECT COUNT(*) c FROM sh_projects"),
      threads: query(nativeDbPath, "SELECT COUNT(*) c FROM projection_threads"),
    });
    return { domainDbPath, nativeDbPath, events, base, counts };
  });

const cleanup = (dir: string) =>
  Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
const tmp = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-update-"));

it.effect("T3-SH-063: successful trial commits and does not restore data", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    const result = yield* Effect.promise(() => runUpdate(s.base()));
    assert.equal(result.status, "committed");
    assert.deepEqual(s.counts(), { projects: 2, threads: 2 });
    assert.equal(readMarker(NodePath.join(dir, "profile"))?.state, "COMMITTED");
    assert.deepEqual(s.events, ["stop", "swap", "resume"]);
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it.effect("T3-SH-063: failed trial or readiness restores BOTH databases before commit", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    const before = s.counts();
    const notReady = yield* Effect.promise(() =>
      runUpdate(s.base({ readiness: async () => false })),
    );
    assert.deepEqual(notReady, { status: "rolled_back", reason: "readiness_failed" });
    assert.deepEqual(s.counts(), before);
    // Migration fails midway: domain already changed, native migration throws.
    const partial = yield* Effect.promise(() =>
      runUpdate(
        s.base({
          trialMigrate: async () => {
            const d = new NodeSqlite.DatabaseSync(s.domainDbPath);
            d.exec(
              "INSERT INTO sh_projects(id,name,normalized_name) VALUES ('half','Half','half')",
            );
            d.close();
            throw new Error("native_migration_failed");
          },
        }),
      ),
    );
    assert.deepEqual(partial, { status: "rolled_back", reason: "native_migration_failed" });
    assert.deepEqual(s.counts(), before);
    assert.equal(query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='half'"), 0);
    assert.equal(readMarker(NodePath.join(dir, "profile"))?.state, "ROLLED_BACK");
    assert.include(s.events, "restoreRuntime");
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it.effect.each([
  "PREPARED",
  "BACKED_UP",
  "TRIALING",
  "COMMITTED",
] as const satisfies ReadonlyArray<UpdateState>)(
  "T3-SH-063: crash after marker %s recovers deterministically",
  (state) => {
    const dir = tmp();
    return Effect.gen(function* () {
      const s = yield* setup(dir);
      const before = s.counts();
      const error = yield* Effect.promise(() =>
        runUpdate({ ...s.base(), crashAfter: state }).catch((e: unknown) => e),
      );
      assert.isTrue(error instanceof SimulatedCrash);
      // Simulate whatever a half-run trial may have written after the crash point.
      if (state !== "PREPARED" && state !== "BACKED_UP") {
        const d = new NodeSqlite.DatabaseSync(s.domainDbPath);
        d.exec("INSERT INTO sh_projects(id,name,normalized_name) VALUES ('crashdata','C','c')");
        d.close();
      }
      const outcome = yield* Effect.promise(() =>
        recoverUpdate({ ...s.base(), supportedDomainVersion: 27 }),
      );
      if (state === "COMMITTED") {
        assert.equal(outcome.action, "forward_only");
        // post-commit data is never rolled back automatically
        assert.equal(
          query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='crashdata'"),
          1,
        );
      } else {
        assert.deepEqual(outcome, { action: "rolled_back", from: state });
        assert.deepEqual(s.counts(), before);
        assert.equal(
          query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='crashdata'"),
          0,
        );
      }
      // recovery is idempotent
      const again = yield* Effect.promise(() =>
        recoverUpdate({ ...s.base(), supportedDomainVersion: 27 }),
      );
      assert.equal(again.action, state === "COMMITTED" ? "forward_only" : "none");
    }).pipe(Effect.ensuring(cleanup(dir)));
  },
);

it.effect("T3-SH-063: tampered snapshot is not restored over live data", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    yield* Effect.promise(() =>
      runUpdate({ ...s.base(), crashAfter: "TRIALING" }).catch(() => undefined),
    );
    const marker = readMarker(NodePath.join(dir, "profile"))!;
    NodeFS.appendFileSync(NodePath.join(marker.backupDir, "native.sqlite"), "x");
    const outcome = yield* Effect.promise(() =>
      recoverUpdate({ ...s.base(), supportedDomainVersion: 27 }),
    );
    assert.equal(outcome.action, "needs_operator");
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it("T3-SH-063: compatibility, upstream-feed refusal and bundle hashes", () => {
  const cur = { domainSchemaVersion: 26, workerProtocol: 1, target };
  assert.deepEqual(checkCompatibility(cur, candidate), { ok: true, migration: "forward" });
  assert.deepEqual(checkCompatibility(cur, { ...candidate, domainSchemaVersion: 26 }), {
    ok: true,
    migration: "none",
  });
  assert.deepEqual(checkCompatibility(cur, { ...candidate, domainSchemaVersion: 25 }), {
    ok: false,
    reason: "schema_downgrade",
  });
  assert.deepEqual(checkCompatibility(cur, { ...candidate, workerProtocol: 2 }), {
    ok: false,
    reason: "worker_protocol_mismatch",
  });
  assert.deepEqual(
    checkCompatibility(cur, { ...candidate, target: { os: "darwin", arch: "arm64" } }),
    { ok: false, reason: "target_mismatch" },
  );
  assert.deepEqual(
    checkCompatibility(cur, { ...candidate, feedUrl: "https://t3.codes/releases" }),
    { ok: false, reason: "upstream_feed_not_allowed" },
  );
  assert.deepEqual(
    checkCompatibility(cur, { ...candidate, feedUrl: "https://evil.example/feed" }),
    { ok: false, reason: "feed_host_not_semanggi" },
  );
  assert.deepEqual(checkCompatibility(cur, { ...candidate, feedUrl: "nope" }), {
    ok: false,
    reason: "feed_url_invalid",
  });

  const dir = tmp();
  const artifact = NodePath.join(dir, "app.bin");
  const worker = NodePath.join(dir, "worker.bin");
  const core = NodePath.join(dir, "core.bin");
  const model = NodePath.join(dir, "model.json");
  NodeFS.writeFileSync(artifact, "A");
  NodeFS.writeFileSync(worker, "W");
  NodeFS.writeFileSync(core, "C");
  NodeFS.writeFileSync(model, "M");
  const hash = (t: string) =>
    require("node:crypto").createHash("sha256").update(t).digest("hex") as string;
  const manifest = {
    ...candidate,
    artifactSha256: hash("A"),
    workerSha256: hash("W"),
    coreSha256: hash("C"),
    modelDigest: hash("M"),
  };
  const paths = {
    artifactPath: artifact,
    workerPath: worker,
    corePath: core,
    modelManifestPath: model,
  };
  assert.deepEqual(verifyBundle(paths, manifest), {
    ok: true,
  });
  NodeFS.writeFileSync(worker, "W2");
  assert.deepEqual(verifyBundle(paths, manifest), {
    ok: false,
    reason: "worker_hash_mismatch",
  });
  NodeFS.writeFileSync(worker, "W");
  NodeFS.writeFileSync(core, "C2");
  assert.deepEqual(verifyBundle(paths, manifest), { ok: false, reason: "core_hash_mismatch" });
  NodeFS.writeFileSync(core, "C");
  NodeFS.writeFileSync(model, "M2");
  assert.deepEqual(verifyBundle(paths, manifest), { ok: false, reason: "model_hash_mismatch" });
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

it.effect("T3-SH-063: an incompatible candidate is refused before anything is touched", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    const result = yield* Effect.promise(() =>
      runUpdate({ ...s.base(), candidate: { ...candidate, workerProtocol: 9 } }),
    );
    assert.deepEqual(result, { status: "refused", reason: "worker_protocol_mismatch" });
    const unsafeVersion = yield* Effect.promise(() =>
      runUpdate({ ...s.base(), candidate: { ...candidate, semanggiVersion: "1/../../outside" } }),
    );
    assert.deepEqual(unsafeVersion, { status: "refused", reason: "invalid_version" });
    assert.deepEqual(s.events, []);
    assert.isNull(readMarker(NodePath.join(dir, "profile")));
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it.effect(
  "T3-SH-063: desktop phases back up before install, trial on first boot, commit when ready",
  () => {
    const dir = tmp();
    return Effect.gen(function* () {
      const s = yield* setup(dir);
      const paths = {
        runtimeDir: NodePath.join(dir, "runtime"),
        stateDir: NodePath.dirname(s.domainDbPath),
        backupRoot: NodePath.join(dir, "backups"),
      };
      NodeFS.renameSync(s.nativeDbPath, NodePath.join(paths.stateDir, "statev2.sqlite"));
      const before = s.counts();
      const build = { semanggi: "0.1.7", t3Tag: "v0.1.7", t3Commit: "x" };
      assert.equal(prepareDesktopInstall(paths, { build, toVersion: "0.1.8" }).status, "prepared");
      assert.equal(readMarker(paths.runtimeDir)?.state, "BACKED_UP");
      // New build boots: trial starts; migration then half-changes the data and the backend never becomes ready.
      assert.deepEqual(
        beginDesktopBoot(paths, {
          appVersion: "0.1.8",
          supportedDomainVersion: CURRENT_DOMAIN_SCHEMA_VERSION,
        }),
        { action: "trial_started" },
      );
      const d = new NodeSqlite.DatabaseSync(s.domainDbPath);
      d.exec("INSERT INTO sh_projects(id,name,normalized_name) VALUES ('half','H','h')");
      d.close();
      assert.deepEqual(
        beginDesktopBoot(paths, {
          appVersion: "0.1.8",
          supportedDomainVersion: CURRENT_DOMAIN_SCHEMA_VERSION,
        }),
        { action: "restored", reason: "trial_never_committed" },
      );
      assert.deepEqual(s.counts(), before);
      assert.deepEqual(
        beginDesktopBoot(paths, {
          appVersion: "0.1.8",
          supportedDomainVersion: CURRENT_DOMAIN_SCHEMA_VERSION,
        }),
        { action: "none" },
      );

      // Second attempt succeeds: ready commits, a later boot leaves data alone.
      prepareDesktopInstall(paths, { build, toVersion: "0.1.9" });
      beginDesktopBoot(paths, { appVersion: "0.1.9", supportedDomainVersion: 26 });
      assert.isTrue(commitDesktopBoot(paths));
      assert.isFalse(commitDesktopBoot(paths));
      assert.deepEqual(
        beginDesktopBoot(paths, { appVersion: "0.1.9", supportedDomainVersion: 26 }),
        { action: "none" },
      );

      // Install that never happened (old build starts again) does not restore data.
      prepareDesktopInstall(paths, { build: { ...build, semanggi: "0.1.9" }, toVersion: "0.2.0" });
      const d2 = new NodeSqlite.DatabaseSync(s.domainDbPath);
      d2.exec("INSERT INTO sh_projects(id,name,normalized_name) VALUES ('later','L','l')");
      d2.close();
      assert.deepEqual(
        beginDesktopBoot(paths, { appVersion: "0.1.9", supportedDomainVersion: 26 }),
        { action: "none" },
      );
      assert.equal(query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='later'"), 1);
    }).pipe(Effect.ensuring(cleanup(dir)));
  },
);

it.effect(
  "T3-SH-063: the desktop schema constant tracks Storage.ts and a missing store skips the backup",
  () => {
    const dir = tmp();
    return Effect.gen(function* () {
      const s = yield* setup(dir);
      assert.equal(
        query(s.domainDbPath, "SELECT MAX(version) c FROM sh_migrations"),
        CURRENT_DOMAIN_SCHEMA_VERSION,
      );
      const empty = {
        runtimeDir: NodePath.join(dir, "r2"),
        stateDir: NodePath.join(dir, "none"),
        backupRoot: NodePath.join(dir, "b2"),
      };
      assert.deepEqual(
        prepareDesktopInstall(empty, {
          build: { semanggi: "a", t3Tag: "a", t3Commit: "a" },
          toVersion: "b",
        }),
        { status: "skipped" },
      );
      assert.isNull(readMarker(empty.runtimeDir));
    }).pipe(Effect.ensuring(cleanup(dir)));
  },
);

it.effect("desktop encrypted update restores only with the correct unwrapped key", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    const paths = {
      runtimeDir: NodePath.join(dir, "runtime"),
      stateDir: NodePath.dirname(s.domainDbPath),
      backupRoot: NodePath.join(dir, "backups"),
    };
    NodeFS.renameSync(s.nativeDbPath, NodePath.join(paths.stateDir, "statev2.sqlite"));
    const before = s.counts();
    const key = Buffer.alloc(32, 17);
    assert.deepEqual(
      prepareDesktopInstall(paths, {
        build: { semanggi: "0.1.7", t3Tag: "v0.1.7", t3Commit: "x" },
        toVersion: "1/../../outside",
      }),
      { status: "failed", reason: "invalid_version" },
    );
    assert.isNull(readMarker(paths.runtimeDir));
    assert.deepEqual(
      prepareDesktopInstall(paths, {
        build: { semanggi: "0.1.7", t3Tag: "v0.1.7", t3Commit: "x" },
        toVersion: "0.1.8",
        encryption: () => {
          throw new Error("keychain unavailable");
        },
      }),
      { status: "failed", reason: "backup_key_unavailable" },
    );
    assert.isNull(readMarker(paths.runtimeDir));
    const victim = NodePath.join(dir, "marker-sentinel");
    const oldTmp = NodePath.join(paths.runtimeDir, "update-state.json.tmp");
    if (HostProcess.Platform.defaultValue() !== "win32") {
      NodeFS.mkdirSync(paths.runtimeDir, { recursive: true });
      NodeFS.writeFileSync(victim, "unchanged");
      NodeFS.symlinkSync(victim, oldTmp);
    }
    const prepared = prepareDesktopInstall(paths, {
      build: { semanggi: "0.1.7", t3Tag: "v0.1.7", t3Commit: "x" },
      toVersion: "0.1.8",
      encryption: () => ({ key: Buffer.from(key), wrappedKey: "wrapped-fixture" }),
    });
    assert.equal(prepared.status, "prepared");
    if (HostProcess.Platform.defaultValue() !== "win32") {
      assert.equal(NodeFS.readFileSync(victim, "utf8"), "unchanged");
      assert.isTrue(NodeFS.lstatSync(oldTmp).isSymbolicLink());
      assert.equal(
        NodeFS.statSync(NodePath.join(paths.runtimeDir, "update-state.json")).mode & 0o777,
        0o600,
      );
    }
    const marker = readMarker(paths.runtimeDir);
    assert.equal(marker?.encryption, "aes-256-gcm-v1");
    assert.isDefined(marker);
    if (!marker) return;
    const markerFile = NodePath.join(paths.runtimeDir, "update-state.json");
    const originalMarker = NodeFS.readFileSync(markerFile, "utf8");
    for (const change of [
      { state: "COMMITTED" },
      { backupDir: NodePath.join(dir, "elsewhere") },
      { toVersion: "9.9.9" },
    ]) {
      NodeFS.writeFileSync(markerFile, JSON.stringify({ ...marker, ...change }));
      assert.deepEqual(
        beginDesktopBoot(paths, {
          appVersion: "0.1.8",
          supportedDomainVersion: 26,
          unwrapBackupKey: () => Buffer.from(key),
          requireAuthenticatedMarker: true,
        }),
        { action: "needs_operator", reason: "marker_authentication_failed" },
      );
    }
    NodeFS.writeFileSync(
      markerFile,
      JSON.stringify({
        state: "COMMITTED",
        backupDir: marker.backupDir,
        fromVersion: marker.fromVersion,
        toVersion: marker.toVersion,
        updatedAt: marker.updatedAt,
      }),
    );
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: () => Buffer.from(key),
        requireAuthenticatedMarker: true,
      }),
      { action: "needs_operator", reason: "legacy_marker_requires_operator" },
    );
    NodeFS.writeFileSync(markerFile, originalMarker);
    assert.isFalse(NodeFS.existsSync(NodePath.join(marker.backupDir, "semanggi.sqlite")));
    assert.isTrue(NodeFS.existsSync(NodePath.join(marker.backupDir, "manifest.enc")));
    assert.deepEqual(beginDesktopBoot(paths, { appVersion: "0.1.8", supportedDomainVersion: 26 }), {
      action: "needs_operator",
      reason: "backup_key_unavailable",
    });
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: () => Buffer.alloc(32, 18),
      }),
      { action: "needs_operator", reason: "marker_authentication_failed" },
    );
    assert.equal(readMarker(paths.runtimeDir)?.state, "BACKED_UP");
    assert.isDefined(marker.workspaceId);
    const workspace = NodePath.join(paths.runtimeDir, `update-work-${marker.workspaceId}`);
    const crash = NodeChildProcess.spawnSync("node", [
      "-e",
      "const fs=require('node:fs'); const p=require('node:path'); const d=process.argv[1]; fs.mkdirSync(d); fs.mkdirSync(p.join(d,'snapshot.incomplete')); fs.writeFileSync(p.join(d,'snapshot.incomplete','crash-plaintext'),'private'); process.kill(process.pid,'SIGKILL');",
      workspace,
    ]);
    assert.notEqual(crash.status, 0);
    const unrelated = NodePath.join(paths.runtimeDir, "unrelated");
    NodeFS.mkdirSync(unrelated);
    NodeFS.writeFileSync(NodePath.join(unrelated, "sentinel"), "keep");
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: () => Buffer.alloc(32, 18),
      }),
      { action: "needs_operator", reason: "marker_authentication_failed" },
    );
    assert.isTrue(
      NodeFS.existsSync(NodePath.join(workspace, "snapshot.incomplete", "crash-plaintext")),
    );
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: () => Buffer.from(key),
      }),
      { action: "trial_started" },
    );
    assert.isFalse(NodeFS.existsSync(workspace));
    assert.equal(NodeFS.readFileSync(NodePath.join(unrelated, "sentinel"), "utf8"), "keep");
    const originalTrial = NodeFS.readFileSync(markerFile, "utf8");
    const trialMarker = JSON.parse(originalTrial) as Record<string, unknown>;
    NodeFS.writeFileSync(
      markerFile,
      JSON.stringify({ ...trialMarker, backupDir: NodePath.join(dir, "elsewhere") }),
    );
    assert.throws(() => commitDesktopBoot(paths, undefined, () => Buffer.from(key), true));
    assert.equal(readMarker(paths.runtimeDir)?.state, "TRIALING");
    NodeFS.writeFileSync(markerFile, originalTrial);
    if (HostProcess.Platform.defaultValue() !== "win32") {
      NodeFS.symlinkSync(unrelated, workspace);
      assert.deepEqual(
        beginDesktopBoot(paths, {
          appVersion: "0.1.8",
          supportedDomainVersion: 26,
          unwrapBackupKey: () => Buffer.from(key),
        }),
        { action: "needs_operator", reason: "workspace_cleanup_failed" },
      );
      assert.equal(NodeFS.readFileSync(NodePath.join(unrelated, "sentinel"), "utf8"), "keep");
      NodeFS.unlinkSync(workspace);
    }
    const domain = new NodeSqlite.DatabaseSync(s.domainDbPath);
    domain.exec("INSERT INTO sh_projects(id,name,normalized_name) VALUES ('half','H','h')");
    domain.close();
    const native = new NodeSqlite.DatabaseSync(s.nativeDbPath);
    native.exec("INSERT INTO projection_threads VALUES ('half-native')");
    native.close();
    const restoreSentinel = NodePath.join(dir, "restore-sentinel");
    if (HostProcess.Platform.defaultValue() !== "win32") {
      NodeFS.writeFileSync(restoreSentinel, "keep");
      NodeFS.symlinkSync(restoreSentinel, `${s.domainDbPath}.restore-tmp`);
    }
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: () => Buffer.alloc(32, 18),
      }),
      { action: "needs_operator", reason: "marker_authentication_failed" },
    );
    assert.equal(query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='half'"), 1);
    if (HostProcess.Platform.defaultValue() !== "win32") {
      const source = new URL("../../../../packages/shared/src/semanggiUpdate.ts", import.meta.url)
        .href;
      const interrupted = NodeChildProcess.spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "-e",
          `const fs=require('node:fs'); const m=require('node:module'); const p=JSON.parse(process.argv[2]); const original=fs.renameSync; fs.renameSync=(a,b)=>{original(a,b); if(b===require('node:path').join(p.stateDir,'semanggi.sqlite')) process.kill(process.pid,'SIGKILL');}; m.syncBuiltinESMExports(); import(process.argv[1]).then(({beginDesktopBoot})=>{beginDesktopBoot(p,{appVersion:'0.1.8',supportedDomainVersion:26,unwrapBackupKey:()=>Buffer.from(process.argv[3],'hex')});process.exit(31);}).catch(e=>{console.error(e);process.exit(32)});`,
          source,
          JSON.stringify(paths),
          key.toString("hex"),
        ],
        { encoding: "utf8", timeout: 30000 },
      );
      assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr);
      assert.equal(readMarker(paths.runtimeDir)?.state, "TRIALING");
      assert.equal(query(s.domainDbPath, "SELECT COUNT(*) c FROM sh_projects WHERE id='half'"), 0);
      assert.equal(
        query(
          s.nativeDbPath,
          "SELECT COUNT(*) c FROM projection_threads WHERE thread_id='half-native'",
        ),
        1,
      );
      assert.isTrue(NodeFS.existsSync(workspace));
    }
    assert.deepEqual(
      beginDesktopBoot(paths, {
        appVersion: "0.1.8",
        supportedDomainVersion: 26,
        unwrapBackupKey: (wrapped) => {
          assert.equal(wrapped, "wrapped-fixture");
          return Buffer.from(key);
        },
      }),
      { action: "restored", reason: "trial_never_committed" },
    );
    assert.deepEqual(s.counts(), before);
    assert.isFalse(NodeFS.existsSync(workspace));
    if (HostProcess.Platform.defaultValue() !== "win32") {
      assert.equal(NodeFS.readFileSync(restoreSentinel, "utf8"), "keep");
      assert.isTrue(NodeFS.lstatSync(`${s.domainDbPath}.restore-tmp`).isSymbolicLink());
    }
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it.effect("desktop recovery refuses corrupted or pending markers without changing stores", () => {
  const dir = tmp();
  return Effect.gen(function* () {
    const s = yield* setup(dir);
    const paths = {
      runtimeDir: NodePath.join(dir, "runtime"),
      stateDir: NodePath.dirname(s.domainDbPath),
      backupRoot: NodePath.join(dir, "backups"),
    };
    NodeFS.mkdirSync(paths.runtimeDir, { recursive: true });
    const markerPath = NodePath.join(paths.runtimeDir, "update-state.json");
    const build = { semanggi: "0.1.7", t3Tag: "v0.1.7", t3Commit: "x" };
    const before = s.counts();
    for (const invalid of [
      "{broken",
      "null",
      JSON.stringify({ state: "TRIALING" }),
      JSON.stringify({
        state: "unexpected",
        backupDir: "x",
        fromVersion: "x",
        toVersion: "y",
        updatedAt: "z",
      }),
    ]) {
      NodeFS.writeFileSync(markerPath, invalid);
      assert.deepEqual(
        beginDesktopBoot(paths, { appVersion: "0.1.8", supportedDomainVersion: 26 }),
        { action: "needs_operator", reason: "invalid_update_marker" },
      );
      const recovery = yield* Effect.promise(() =>
        recoverUpdate({ ...s.base(), profileDir: paths.runtimeDir, supportedDomainVersion: 26 }),
      );
      assert.deepEqual(recovery, { action: "needs_operator", reason: "invalid_update_marker" });
      assert.deepEqual(prepareDesktopInstall(paths, { build, toVersion: "0.1.8" }), {
        status: "failed",
        reason: "invalid_update_marker",
      });
      assert.equal(NodeFS.readFileSync(markerPath, "utf8"), invalid);
      assert.deepEqual(s.counts(), before);
      assert.deepEqual(s.events, []);
    }
    const pending = JSON.stringify({
      state: "TRIALING",
      backupDir: NodePath.join(dir, "missing-backup"),
      fromVersion: "0.1.7",
      toVersion: "0.1.8",
      updatedAt: "2026-01-01",
    });
    NodeFS.writeFileSync(markerPath, pending);
    assert.deepEqual(beginDesktopBoot(paths, { appVersion: "0.1.8", supportedDomainVersion: 26 }), {
      action: "needs_operator",
      reason: "backup_unverified:incomplete_backup",
    });
    assert.deepEqual(prepareDesktopInstall(paths, { build, toVersion: "0.1.9" }), {
      status: "failed",
      reason: "update_recovery_required",
    });
    assert.equal(NodeFS.readFileSync(markerPath, "utf8"), pending);
    assert.deepEqual(s.counts(), before);
  }).pipe(Effect.ensuring(cleanup(dir)));
});
