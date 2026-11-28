// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Store from "./VectorIndexStore.ts";
import * as Storage from "./Storage.ts";

const permitSource = Effect.fn("test.permitSource")(function* (sourceHash: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s',${Storage.UNASSIGNED_PROJECT_ID},'work')`;
  yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s','e','t','bound')`;
  yield* sql`INSERT INTO sh_source_admissions(environment_id,thread_id,message_id,project_id,source_sequence,source_hash,state,revision)
    VALUES ('e','t','m',${Storage.UNASSIGNED_PROJECT_ID},1,${sourceHash},'allowed',1)`;
});

it.effect("persists versioned tombstones and rejects stale acknowledgements across restart", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-vector-"));
  const path = NodePath.join(dir, "semanggi.sqlite");
  const encodedMessage = JSON.stringify({ id: "m", threadId: "t", text: "private example" });
  const sourceHash = NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex");
  const base = {
    generation: "g",
    modelDigest: "model-a",
    environmentId: "e",
    threadId: "t",
    messageId: "m",
    sourceSequence: 1,
    sourceHash,
  };
  const run = Effect.gen(function* () {
    const old = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sh_native_projection VALUES ('e','t',1,'title',0)`;
      yield* sql`INSERT INTO sh_message_projection VALUES ('e','t','m',1,'user',${sourceHash},0)`;
      yield* permitSource(sourceHash);
      assert.deepEqual(
        yield* Store.stageSource({ ...base, source: { admission: "allowed", encodedMessage } }),
        { jobs: 1 },
      );
      assert.deepEqual(
        yield* Store.stageSource({ ...base, source: { admission: "allowed", encodedMessage } }),
        { jobs: 0 },
      );
      const rows = yield* sql<{
        operation_id: string;
        record_id: string;
        record_version: number;
        content_hash: string;
        kind: "UPSERT";
      }>`SELECT * FROM sh_vector_jobs`;
      return rows[0]!;
    }).pipe(Effect.provide(Storage.layerFromPath(path)));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* Store.stageSource({ ...base, source: { admission: "redacted" } }), {
        jobs: 1,
      });
      assert.isDefined(
        yield* Effect.flip(
          Store.stageSource({ ...base, source: { admission: "allowed", encodedMessage } }),
        ),
      );
      assert.isFalse(
        yield* Store.acknowledge({
          operationId: old.operation_id,
          generation: "g",
          modelDigest: "model-a",
          recordId: old.record_id,
          recordVersion: old.record_version,
          contentHash: old.content_hash,
          kind: old.kind,
        }),
      );
      const rows = yield* sql<{
        operation_id: string;
        record_id: string;
        record_version: number;
        content_hash: string;
        kind: "DELETE";
      }>`SELECT * FROM sh_vector_jobs`;
      const job = rows[0]!;
      assert.equal(job.record_version, old.record_version + 1);
      assert.equal(job.kind, "DELETE");
      assert.isDefined(
        yield* Effect.flip(
          Store.stageSource({
            ...base,
            modelDigest: "wrong-model",
            source: { admission: "redacted" },
          }),
        ),
      );
      assert.isFalse(
        yield* Store.acknowledge({
          operationId: job.operation_id,
          generation: "g",
          modelDigest: "wrong-model",
          recordId: job.record_id,
          recordVersion: job.record_version,
          contentHash: job.content_hash,
          kind: job.kind,
        }),
      );
      assert.isFalse(
        yield* Store.acknowledge({
          operationId: job.operation_id,
          generation: "g",
          modelDigest: "model-a",
          recordId: job.record_id,
          recordVersion: job.record_version,
          contentHash: "wrong",
          kind: job.kind,
        }),
      );
      assert.isTrue(
        yield* Store.acknowledge({
          operationId: job.operation_id,
          generation: "g",
          modelDigest: "model-a",
          recordId: job.record_id,
          recordVersion: job.record_version,
          contentHash: job.content_hash,
          kind: job.kind,
        }),
      );
      const chunks = yield* sql<{
        deleted: number;
        record_version: number;
      }>`SELECT deleted,record_version FROM sh_vector_chunks`;
      assert.deepEqual(chunks, [{ deleted: 1, record_version: 2 }]);
    }).pipe(Effect.provide(Storage.layerFromPath(path)));
  });
  return run.pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
  );
});

it.effect("rejects mismatched and deleted sources before staging content", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const encodedMessage = JSON.stringify({ id: "m", threadId: "t", text: "private example" });
    const sourceHash = NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex");
    const input = {
      generation: "g",
      modelDigest: "model-a",
      environmentId: "e",
      threadId: "t",
      messageId: "m",
      sourceSequence: 1,
      sourceHash,
      source: { admission: "allowed" as const, encodedMessage },
    };
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t',1,'title',0)`;
    yield* sql`INSERT INTO sh_message_projection VALUES ('e','t','m',1,'user',${sourceHash},0)`;
    yield* permitSource(sourceHash);
    assert.isDefined(
      yield* Effect.flip(
        Store.stageSource({
          ...input,
          source: {
            admission: "allowed",
            encodedMessage: encodedMessage.replace("private", "forged"),
          },
        }),
      ),
    );
    assert.isDefined(yield* Effect.flip(Store.stageSource({ ...input, sourceSequence: 2 })));
    assert.isDefined(
      yield* Effect.flip(Store.stageSource({ ...input, modelDigest: "legacy-unverified" })),
    );
    yield* sql`UPDATE sh_message_projection SET deleted=1 WHERE environment_id='e' AND thread_id='t' AND message_id='m'`;
    assert.isDefined(yield* Effect.flip(Store.stageSource(input)));
    assert.equal((yield* sql`SELECT * FROM sh_vector_chunks`).length, 0);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("holds an acknowledgement when the source advances before the index job finishes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const encodedMessage = JSON.stringify({ id: "m", threadId: "t", text: "old" });
    const sourceHash = NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex");
    const input = {
      generation: "g",
      modelDigest: "model-a",
      environmentId: "e",
      threadId: "t",
      messageId: "m",
      sourceSequence: 1,
      sourceHash,
    };
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t',1,'title',0)`;
    yield* sql`INSERT INTO sh_message_projection VALUES ('e','t','m',1,'user',${sourceHash},0)`;
    yield* permitSource(sourceHash);
    yield* Store.stageSource({ ...input, source: { admission: "allowed", encodedMessage } });
    const rows = yield* sql<{
      operation_id: string;
      record_id: string;
      record_version: number;
      content_hash: string;
    }>`SELECT * FROM sh_vector_jobs`;
    const job = rows[0]!;
    yield* sql`UPDATE sh_message_projection SET source_sequence=2,deleted=1 WHERE environment_id='e' AND thread_id='t' AND message_id='m'`;
    assert.isFalse(
      yield* Store.acknowledge({
        operationId: job.operation_id,
        generation: "g",
        modelDigest: "model-a",
        recordId: job.record_id,
        recordVersion: job.record_version,
        contentHash: job.content_hash,
        kind: "UPSERT",
      }),
    );
    yield* Store.stageSource({ ...input, sourceSequence: 2, source: { admission: "redacted" } });
    const tombstones = yield* sql<{
      record_version: number;
      kind: string;
    }>`SELECT record_version,kind FROM sh_vector_jobs`;
    assert.deepEqual(tombstones, [{ record_version: 2, kind: "DELETE" }]);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
