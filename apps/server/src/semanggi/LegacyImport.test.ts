// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { continueArchiveSession, readArchive, runLegacyImport } from "./LegacyImport.ts";
import { layerFromPath, UNASSIGNED_PROJECT_ID } from "./Storage.ts";

const hash = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

const makeLegacy = (path: string, extra = "") => {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec(`
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE sections(id TEXT PRIMARY KEY, project_id TEXT, parent_section_id TEXT, name TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project_id TEXT, section_id TEXT, mode TEXT, title TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, role TEXT, text TEXT, excluded INTEGER DEFAULT 0, redacted INTEGER DEFAULT 0);
    INSERT INTO projects VALUES ('p0','Unknown'),('p1','Riset'),('p2','Docs');
    INSERT INTO sections VALUES ('s1','p1',NULL,'A'),('s2','p1','s1','B'),('s3','p1','s2','C'),('s4','p1','s3','D'),('s5','p1','s4','E');
    INSERT INTO sessions VALUES ('t1','p1','s2','code','First'),('t2','p0',NULL,'work','Loose');
    INSERT INTO messages VALUES ('m1','t1',1,'user','hello',0,0),('m2','t1',2,'assistant','key sk-abcdefghijklmnop12345 here',0,0),
      ('m3','t1',3,'user','private',1,0),('m4','t1',4,'user','old forbidden text',0,1),('m5','t2',1,'user','x',0,0);
    ${extra}
  `);
  db.close();
};

const withTarget = <A>(dir: string, body: (target: string) => A) =>
  Effect.gen(function* () {
    const target = NodePath.join(dir, "semanggi.sqlite");
    yield* Effect.gen(function* () {
      yield* SqlClient.SqlClient;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('existing','Riset','riset')`;
    }).pipe(Effect.provide(layerFromPath(target)));
    return body(target);
  });

it.effect(
  "T3-SH-060: preview, apply, replay, redaction, read-only archive, source untouched",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-import-"));
    return withTarget(dir, (target) => {
      const source = NodePath.join(dir, "legacy.sqlite");
      makeLegacy(source);
      const before = hash(source);

      const preview = runLegacyImport({ sourcePath: source, targetPath: target, mode: "preview" });
      assert.equal(preview.status, "preview");
      if (preview.status !== "preview") return;
      assert.deepEqual(preview.report.counts, {
        projects: 3,
        sections: 5,
        sessions: 2,
        messages: 4,
        excludedMessages: 1,
        redactedMessages: 2,
        flattenedSections: 1,
      });
      assert.deepEqual(
        preview.report.conflicts.map((c) => c.renamedTo),
        ["Riset (imported)"],
      );
      assert.isTrue(preview.report.unknownProjectMappedToUnassigned);
      // preview writes nothing
      const probe = new NodeSqlite.DatabaseSync(target, { readOnly: true });
      assert.equal(
        (probe.prepare("SELECT COUNT(*) c FROM sh_import_runs").get() as { c: number }).c,
        0,
      );
      probe.close();

      const applied = runLegacyImport({ sourcePath: source, targetPath: target, mode: "apply" });
      assert.equal(applied.status, "applied");
      if (applied.status !== "applied") return;
      const replay = runLegacyImport({ sourcePath: source, targetPath: target, mode: "apply" });
      assert.equal(replay.status, "replayed");
      if (replay.status !== "replayed") return;
      assert.equal(replay.runId, applied.runId);

      const db = new NodeSqlite.DatabaseSync(target);
      const count = (sqlText: string) => (db.prepare(sqlText).get() as { c: number }).c;
      assert.equal(count("SELECT COUNT(*) c FROM sh_projects"), 4); // Unassigned, existing, 2 imported
      assert.equal(count("SELECT COUNT(*) c FROM sh_sections"), 5);
      assert.equal(count("SELECT COUNT(*) c FROM sh_archive_sessions"), 2);
      assert.equal(count("SELECT COUNT(*) c FROM sh_thread_bindings"), 0);
      assert.equal(count("SELECT COUNT(*) c FROM sh_sessions"), 0);
      assert.equal(
        count(
          `SELECT COUNT(*) c FROM sh_archive_sessions WHERE project_id='${UNASSIGNED_PROJECT_ID}'`,
        ),
        1,
      );
      const dump = JSON.stringify(db.prepare("SELECT * FROM sh_archive_messages").all());
      assert.isFalse(dump.includes("sk-abcdefghijklmnop"));
      assert.isFalse(dump.includes("old forbidden text"));
      assert.isFalse(dump.includes("private"));
      assert.throws(() => db.exec("UPDATE sh_archive_messages SET text='x'"));
      assert.throws(() => db.exec("DELETE FROM sh_archive_messages"));
      db.close();

      const session = (
        new NodeSqlite.DatabaseSync(target, { readOnly: true })
          .prepare("SELECT id FROM sh_archive_sessions WHERE source_old_id='t1'")
          .get() as { id: string }
      ).id;
      assert.equal(readArchive(target, session)?.messages.length, 3);
      const cont = continueArchiveSession(target, session);
      assert.equal(cont.status, "created");
      assert.equal(continueArchiveSession(target, session).status, "already_continued");
      assert.equal(readArchive(target, session)?.messages.length, 3);

      // Changed source after an applied run needs an explicit decision.
      const db2 = new NodeSqlite.DatabaseSync(source);
      db2.exec("INSERT INTO messages VALUES ('m9','t2',2,'user','new',0,0)");
      db2.close();
      const changed = runLegacyImport({ sourcePath: source, targetPath: target, mode: "apply" });
      assert.equal(changed.status, "needs_decision");
      const decided = runLegacyImport({
        sourcePath: source,
        targetPath: target,
        mode: "apply",
        decision: "new_run",
      });
      assert.equal(decided.status, "applied");
      assert.notEqual(hash(source), before);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  },
);

it.effect(
  "T3-SH-060: unsupported schema is rejected without writing; source bytes unchanged",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-import-bad-"));
    return withTarget(dir, (target) => {
      const source = NodePath.join(dir, "bad.sqlite");
      const db = new NodeSqlite.DatabaseSync(source);
      db.exec("CREATE TABLE projects(id TEXT)");
      db.close();
      const before = hash(source);
      const result = runLegacyImport({ sourcePath: source, targetPath: target, mode: "apply" });
      assert.equal(result.status, "unsupported_schema");
      assert.equal(hash(source), before);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  },
);
