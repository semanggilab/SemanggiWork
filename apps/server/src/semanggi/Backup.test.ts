// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { createBackup, restoreBackup, verifyBackup } from "./Backup.ts";
import { layerFromPath } from "./Storage.ts";

const BUILD = { semanggi: "0.1.0", t3Tag: "v0.1.7", t3Commit: "7f0f4f1722" };

const fixture = (dir: string) =>
  Effect.gen(function* () {
    const domainPath = NodePath.join(dir, "live", "semanggi.sqlite");
    const nativePath = NodePath.join(dir, "live", "statev2.sqlite");
    const attachments = NodePath.join(dir, "live", "attachments");
    NodeFS.mkdirSync(attachments, { recursive: true });
    yield* Effect.void.pipe(Effect.provide(layerFromPath(domainPath)));
    const domain = new NodeSqlite.DatabaseSync(domainPath);
    domain.exec("PRAGMA journal_mode = WAL");
    domain.exec(`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p1','Riset','riset');
      INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p1','work'),('s2','p1','code');
      INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','env','thread-1','bound'),('s2','env','thread-gone','bound');`);
    // keep the connection open: committed data may live only in the WAL
    const native = new NodeSqlite.DatabaseSync(nativePath);
    native.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE effect_sql_migrations(migration_id INTEGER PRIMARY KEY);
      INSERT INTO effect_sql_migrations VALUES (1),(2);
      CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, body TEXT);
      INSERT INTO orchestration_events VALUES (1,'a'),(2,'b');
      CREATE TABLE projection_threads(thread_id TEXT PRIMARY KEY);
      INSERT INTO projection_threads VALUES ('thread-1');
      CREATE TABLE projection_thread_messages(id TEXT PRIMARY KEY, attachments_json TEXT);
      INSERT INTO projection_thread_messages VALUES ('m1','[{"id":"att-1"},{"id":"att-missing"}]');
      CREATE TABLE auth_sessions(id TEXT, secret TEXT);
      INSERT INTO auth_sessions VALUES ('a','TOP-SECRET-TOKEN');
      CREATE TABLE provider_session_runtime(id TEXT, resume TEXT);
      INSERT INTO provider_session_runtime VALUES ('r','sk-abcdefghijklmnop1234');`);
    NodeFS.writeFileSync(NodePath.join(attachments, "att-1.png"), "image-bytes");
    NodeFS.writeFileSync(NodePath.join(attachments, "unreferenced.png"), "orphan");
    return { domainPath, nativePath, attachments, domain, native };
  });

const cleanup = (dir: string) =>
  Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

it.effect("T3-SH-061: coordinated backup + restore drill into a new profile (AT-10)", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-backup-"));
  return Effect.gen(function* () {
    const f = yield* fixture(dir);
    const dest = NodePath.join(dir, "backups", "set-1");
    let barrierRan = 0;
    const result = createBackup({
      domainDbPath: f.domainPath,
      nativeDbPath: f.nativePath,
      attachmentsDir: f.attachments,
      destination: dest,
      build: BUILD,
      withBarrier: (body) => {
        barrierRan++;
        return body();
      },
    });
    assert.equal(result.status, "complete");
    if (result.status !== "complete") return;
    assert.equal(barrierRan, 1);
    const m = result.manifest;
    assert.equal(m.schema.domainVersion, 26);
    assert.deepEqual(m.watermarks.nativeEventSequence, 2);
    assert.deepEqual(m.attachments, { referenced: 2, included: 1, missing: ["att-missing"] });
    assert.isFalse(m.files.some((x) => x.path.includes("unreferenced")));
    assert.includeMembers([...m.scrubbedTables], ["auth_sessions", "provider_session_runtime"]);
    // credentials are absent from the backup bytes
    for (const file of m.files) {
      const bytes = NodeFS.readFileSync(NodePath.join(dest, file.path)).toString("latin1");
      assert.isFalse(bytes.includes("TOP-SECRET-TOKEN"), file.path);
      assert.isFalse(bytes.includes("sk-abcdefghijklmnop"), file.path);
    }
    // the live stores were not touched (credentials still there)
    assert.equal(
      (f.native.prepare("SELECT COUNT(*) c FROM auth_sessions").get() as { c: number }).c,
      1,
    );
    // an existing destination is never overwritten
    assert.deepEqual(
      createBackup({
        domainDbPath: f.domainPath,
        nativeDbPath: f.nativePath,
        attachmentsDir: f.attachments,
        destination: dest,
        build: BUILD,
      }),
      { status: "refused", reason: "destination_exists" },
    );

    // restore drill
    const profile = NodePath.join(dir, "restored-profile");
    const restored = restoreBackup({
      backupDir: dest,
      profileDir: profile,
      supportedDomainVersion: 26,
    });
    assert.equal(restored.status, "restored");
    if (restored.status !== "restored") return;
    assert.equal(restored.orphanBindings, 1);
    assert.isTrue(restored.indexReset);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(profile, "attachments", "att-1.png"), "utf8"),
      "image-bytes",
    );
    const rd = new NodeSqlite.DatabaseSync(NodePath.join(profile, "semanggi.sqlite"), {
      readOnly: true,
    });
    const states = rd
      .prepare("SELECT session_id, binding_state FROM sh_thread_bindings ORDER BY session_id")
      .all();
    assert.deepEqual(
      states.map((r) => [r.session_id, r.binding_state]),
      [
        ["s1", "bound"],
        ["s2", "NEEDS_RECONCILIATION"],
      ],
    );
    rd.close();
    // the restored domain store opens through the normal migration path and passes integrity
    yield* Effect.void.pipe(
      Effect.provide(layerFromPath(NodePath.join(profile, "semanggi.sqlite"))),
    );
    // no overwrite of a non-empty profile
    assert.deepEqual(
      restoreBackup({ backupDir: dest, profileDir: profile, supportedDomainVersion: 26 }),
      { status: "refused", reason: "profile_not_empty" },
    );
    f.domain.close();
    f.native.close();
  }).pipe(Effect.ensuring(cleanup(dir)));
});

it.effect(
  "T3-SH-061: crash before manifest is not restorable; corruption, newer schema and low disk refused",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-backup-bad-"));
    return Effect.gen(function* () {
      const f = yield* fixture(dir);
      const crashed = NodePath.join(dir, "backups", "crashed");
      assert.throws(() =>
        createBackup({
          domainDbPath: f.domainPath,
          nativeDbPath: f.nativePath,
          attachmentsDir: f.attachments,
          destination: crashed,
          build: BUILD,
          crashBeforeManifest: true,
        }),
      );
      assert.isFalse(NodeFS.existsSync(crashed));
      const leftovers = NodeFS.readdirSync(NodePath.join(dir, "backups")).filter((n) =>
        n.startsWith("crashed.incomplete"),
      );
      assert.equal(leftovers.length, 1);
      const incomplete = NodePath.join(dir, "backups", leftovers[0]!);
      assert.deepEqual(verifyBackup(incomplete, 26), { ok: false, reason: "incomplete_backup" });
      assert.equal(
        restoreBackup({
          backupDir: incomplete,
          profileDir: NodePath.join(dir, "p0"),
          supportedDomainVersion: 26,
        }).status,
        "refused",
      );

      const good = NodePath.join(dir, "backups", "good");
      createBackup({
        domainDbPath: f.domainPath,
        nativeDbPath: f.nativePath,
        attachmentsDir: f.attachments,
        destination: good,
        build: BUILD,
      });
      assert.deepEqual(
        restoreBackup({
          backupDir: good,
          profileDir: NodePath.join(dir, "p-old"),
          supportedDomainVersion: 25,
        }),
        { status: "refused", reason: "schema_too_new" },
      );
      assert.deepEqual(
        restoreBackup({
          backupDir: good,
          profileDir: NodePath.join(dir, "p-disk"),
          supportedDomainVersion: 26,
          freeBytes: 10,
        }),
        { status: "refused", reason: "insufficient_disk" },
      );
      NodeFS.appendFileSync(NodePath.join(good, "attachments", "att-1.png"), "tamper");
      assert.deepEqual(verifyBackup(good, 26), {
        ok: false,
        reason: "checksum_mismatch:attachments/att-1.png",
      });
      assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "p-old")));
      f.domain.close();
      f.native.close();
    }).pipe(Effect.ensuring(cleanup(dir)));
  },
);
