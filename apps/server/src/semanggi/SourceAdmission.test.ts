// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Admission from "./SourceAdmission.ts";
import * as Index from "./VectorIndexStore.ts";
import * as Storage from "./Storage.ts";

it.effect("requires a current scoped admission and atomically tombstones on revocation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const encodedMessage = JSON.stringify({ id: "m", threadId: "t", text: "private" });
    const sourceHash = NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex");
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s',${Storage.UNASSIGNED_PROJECT_ID},'work')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s','e','t','bound')`;
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t',1,'title',0)`;
    yield* sql`INSERT INTO sh_message_projection VALUES ('e','t','m',1,'user',${sourceHash},0)`;
    const scope = {
      environmentId: "e",
      projectId: Storage.UNASSIGNED_PROJECT_ID,
      threadId: "t",
      messageId: "m",
    };
    const stage = {
      generation: "g",
      modelDigest: "model",
      environmentId: "e",
      threadId: "t",
      messageId: "m",
      sourceSequence: 1,
      sourceHash,
      source: { admission: "allowed" as const, encodedMessage },
    };
    assert.isDefined(yield* Effect.flip(Index.stageSource(stage)));
    assert.isDefined(
      yield* Effect.flip(
        Admission.setAdmission({
          ...scope,
          projectId: "wrong",
          expectedRevision: null,
          state: "allowed",
        }),
      ),
    );
    assert.deepEqual(
      yield* Admission.setAdmission({ ...scope, expectedRevision: null, state: "allowed" }),
      { revision: 1 },
    );
    assert.deepEqual(yield* Index.stageSource(stage), { jobs: 1 });
    const old = (yield* sql<{
      operation_id: string;
      record_id: string;
      record_version: number;
      content_hash: string;
    }>`SELECT * FROM sh_vector_jobs`)[0]!;
    assert.isDefined(
      yield* Effect.flip(
        Admission.setAdmission({ ...scope, expectedRevision: null, state: "redacted" }),
      ),
    );
    assert.deepEqual(
      yield* Admission.setAdmission({ ...scope, expectedRevision: 1, state: "redacted" }),
      { revision: 2 },
    );
    assert.isFalse(
      yield* Index.acknowledge({
        operationId: old.operation_id,
        generation: "g",
        modelDigest: "model",
        recordId: old.record_id,
        recordVersion: old.record_version,
        contentHash: old.content_hash,
        kind: "UPSERT",
      }),
    );
    const tombstone = (yield* sql<{
      kind: string;
      record_version: number;
    }>`SELECT kind,record_version FROM sh_vector_jobs`)[0]!;
    assert.deepEqual(tombstone, { kind: "DELETE", record_version: 2 });
    assert.isDefined(yield* Effect.flip(Index.stageSource(stage)));
    assert.deepEqual(
      yield* Admission.setAdmission({ ...scope, expectedRevision: 2, state: "allowed" }),
      { revision: 3 },
    );
    assert.deepEqual(yield* Index.stageSource(stage), { jobs: 1 });
    const updated = (yield* sql<{
      kind: string;
      record_version: number;
    }>`SELECT kind,record_version FROM sh_vector_jobs`)[0]!;
    assert.deepEqual(updated, { kind: "UPSERT", record_version: 3 });
    yield* sql`INSERT INTO sh_ingestion_checkpoints(environment_id,cursor,high_water,state) VALUES ('e',1,1,'LIVE')`;
    const activate = { environmentId: "e", generation: "g", modelDigest: "model" };
    assert.isDefined(yield* Effect.flip(Index.activateGeneration(activate)));
    const job = (yield* sql<{
      operation_id: string;
      record_id: string;
      record_version: number;
      content_hash: string;
    }>`SELECT * FROM sh_vector_jobs`)[0]!;
    assert.isTrue(
      yield* Index.acknowledge({
        operationId: job.operation_id,
        generation: "g",
        modelDigest: "model",
        recordId: job.record_id,
        recordVersion: job.record_version,
        contentHash: job.content_hash,
        kind: "UPSERT",
      }),
    );
    assert.deepEqual(yield* Index.activateGeneration(activate), { cursor: 1 });
    yield* sql`UPDATE sh_message_projection SET source_sequence=2 WHERE environment_id='e' AND thread_id='t' AND message_id='m'`;
    assert.isDefined(yield* Effect.flip(Index.stageSource({ ...stage, sourceSequence: 2 })));
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
