// @effect-diagnostics nodeBuiltinImport:off anyUnknownInErrorContext:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  auditBoundaries,
  ENFORCEMENT_LIMITS,
  exportDiagnostics,
  Metrics,
  redactDeep,
} from "./Diagnostics.ts";
import { layerFromPath } from "./Storage.ts";
import * as Worker from "./VectorWorker.ts";

const BUILD = { semanggi: "0.1.0", t3Tag: "v0.1.7", t3Commit: "7f0f4f1722" };
const SECRETS = [
  "sk-abcdefghijklmnop1234",
  "alice@example.com",
  "Project-Secret-Name",
  "Ultra private message body",
  "0123456789abcdef0123456789abcdef",
];

it.effect(
  "T3-SH-062: export has no names, text, claims or credentials; audit finds stale/forged states",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-diag-"));
    const path = NodePath.join(dir, "semanggi.sqlite");
    return Effect.gen(function* () {
      yield* Effect.void.pipe(Effect.provide(layerFromPath(path)));
      const db = new NodeSqlite.DatabaseSync(path);
      db.exec(`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p1','Project-Secret-Name','project-secret-name');
      INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p1','work');
      INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','env','0123456789abcdef0123456789abcdef','NEEDS_RECONCILIATION');
      INSERT INTO sh_archive_sessions(id,run_id,project_id,mode,title,source_old_id) SELECT 's1','r','p1','work','alice@example.com','x' WHERE 0;
      INSERT INTO sh_brain_evidence(id,environment_id,source_kind,claim,source_ref,observed_at,class,instance_ref,model_slug,effort,created_by,created_at)
        VALUES ('e1','env','doc','token sk-abcdefghijklmnop1234','ref',1,'low','i','m','low','alice@example.com',1);
      INSERT INTO sh_control_plans(id,environment_id,actor_id,op_json,op_hash,plan_revision,state,requires_approval,expected_json,summary,expires_at,approved_hash,approved_revision,created_at,updated_at)
        VALUES ('c1','env','alice@example.com','{"x":"Ultra private message body"}','h1',2,'APPROVED',1,'{}','Ultra private message body',100,'OLD-HASH',1,1,1),
               ('c2','env','a','{}','h2',1,'APPLIED',1,'{}','s',9999999999999,'h2',1,1,1);`);
      db.close();
      const metrics = new Metrics();
      [10, 20, 30, 40, 100].forEach((ms) => metrics.record("search", ms));
      metrics.count("recovery.reconciled", 3);

      const bundle = exportDiagnostics({ domainDbPath: path, build: BUILD, metrics });
      const text = JSON.stringify(bundle);
      for (const secret of SECRETS) assert.isFalse(text.includes(secret), secret);
      assert.deepEqual(bundle.metrics.latency.search, { count: 5, p50: 30, p95: 100, max: 100 });
      assert.equal(bundle.metrics.counters["recovery.reconciled"], 3);
      assert.equal(bundle.recovery.bindings.NEEDS_RECONCILIATION, 1);
      assert.deepEqual(bundle.integrity, ["ok"]);
      assert.equal(bundle.compatibility.domainSchemaVersion, 26);
      assert.equal(
        redactDeep({ k: "sk-abcdefghijklmnop1234 and bob@x.io" }).k,
        "[redacted] and [redacted]",
      );

      const audit = auditBoundaries(path, 1000);
      const codes = audit.findings.map((f) => f.code).sort();
      assert.deepEqual(
        codes,
        [
          "approved_plan_expired",
          "approved_without_binding_hash",
          "binding_needs_reconciliation",
          "credential_shaped_evidence",
          "applied_without_receipt",
        ].sort(),
      );
      assert.isAbove(ENFORCEMENT_LIMITS.length, 3);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  },
);

const badFrames: Record<string, string> = {
  notJson: "process.stdout.write('not json\\n')",
  okWithoutResult:
    "process.stdout.write(JSON.stringify({protocolVersion:1,requestId:r.requestId,operation:r.operation,ok:true})+'\\n')",
  wrongProtocol:
    "process.stdout.write(JSON.stringify({protocolVersion:2,requestId:r.requestId,operation:r.operation,ok:true,result:{}})+'\\n')",
  oversized: "process.stdout.write('x'.repeat(40*1024*1024)+'\\n')",
};

it.live.each(Object.entries(badFrames))(
  "AT-12 malformed worker payload (%s) kills the worker and fails the request",
  ([, emit]) => {
    const script = `
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
  const r=JSON.parse(line);
  if(r.operation==='hello'){process.stdout.write(JSON.stringify({protocolVersion:1,requestId:r.requestId,operation:'hello',ok:true,result:{modelDigest:'digest',dimensions:384,modelStatus:'ready',operations:['health','flush','search','deleteBatch','embedUpsertBatch','shutdown']}})+'\\n');return}
  if(r.operation==='shutdown')process.exit(0);
  ${emit}
});`;
    return Effect.gen(function* () {
      const worker = yield* Worker.VectorWorker;
      const error = yield* Effect.flip(worker.request("health", {}));
      assert.equal(error._tag, "VectorWorkerError");
    }).pipe(
      Effect.provide(
        Worker.layer({
          executable: HostProcess.ExecutablePath.defaultValue(),
          args: ["-e", script],
          modelDir: "m",
          indexDir: "i",
          modelDigest: "digest",
          timeoutMs: 5000,
        }),
      ),
      Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
    );
  },
);
