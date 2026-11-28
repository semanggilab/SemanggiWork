// @effect-diagnostics nodeBuiltinImport:off schemaSyncInEffect:off
import * as NodeCrypto from "node:crypto";
import { MessageId, ThreadId, OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Admission from "./SourceAdmission.ts";
import * as Coordinator from "./VectorIndexCoordinator.ts";
import * as Store from "./VectorIndexStore.ts";
import * as Storage from "./Storage.ts";
import * as Worker from "./VectorWorker.ts";

it.effect("rechecks admission after a worker acknowledgement and delivers the tombstone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const threadId = ThreadId.make("t");
    const message = {
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: MessageId.make("m"),
      threadId,
      runId: null,
      nodeId: null,
      role: "user" as const,
      text: "allowed text",
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    };
    const encode = Schema.encodeSync(
      Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
    );
    const encodedMessage = encode(message);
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
    yield* Admission.setAdmission({ ...scope, expectedRevision: null, state: "allowed" });
    yield* Store.stageSource({
      generation: "g",
      modelDigest: "model",
      environmentId: "e",
      threadId: "t",
      messageId: "m",
      sourceSequence: 1,
      sourceHash,
      source: { admission: "allowed", encodedMessage },
    });
    const adapter = {
      readThread: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projection: {
            thread: { id: threadId, deletedAt: null },
            messages: [message],
            visibleTurnItems: [
              { sourceThreadId: threadId, item: { type: "user_message", messageId: message.id } },
            ],
          },
        }),
    } as unknown as Adapter.NativeAdapter["Service"];
    const worker = Worker.VectorWorker.of({
      request: (operation, payload) =>
        Effect.gen(function* () {
          const request = payload as {
            generation: string;
            operationId: string;
            records: Array<{ recordId: string; recordVersion: number; contentHash: string }>;
          };
          if (operation === "embedUpsertBatch")
            yield* Admission.setAdmission({
              ...scope,
              expectedRevision: 1,
              state: "redacted",
            }).pipe(Effect.orDie);
          const record = request.records[0]!;
          return {
            generation: request.generation,
            operationId: request.operationId,
            modelDigest: "model",
            records: [{ ...record, status: operation === "deleteBatch" ? "deleted" : "applied" }],
          };
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    });
    const run = () =>
      Coordinator.processOne("e").pipe(
        Effect.provideService(Adapter.NativeAdapter, adapter),
        Effect.provideService(Worker.VectorWorker, worker),
      );
    assert.equal((yield* run()).state, "STALE");
    assert.equal(
      (yield* sql<{ kind: string }>`SELECT kind FROM sh_vector_jobs`)[0]?.kind,
      "DELETE",
    );
    assert.equal((yield* run()).state, "ACKNOWLEDGED");
    assert.equal((yield* run()).state, "EMPTY");
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("backs off a failed job without starving another and retries its stable operation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO sh_vector_generations VALUES ('g','model')`;
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t',1,'title',0)`;
    yield* sql`INSERT INTO sh_message_projection VALUES ('e','t','m1',1,'user','h1',1),('e','t','m2',1,'user','h2',1)`;
    yield* sql`INSERT INTO sh_vector_chunks(generation,environment_id,thread_id,message_id,ordinal,record_id,source_sequence,source_hash,chunker_version,start_offset,end_offset,content_hash,record_version,deleted,admission_revision)
      VALUES ('g','e','t','m1',0,'r1',1,'h1','v',0,1,'c1',2,1,0),('g','e','t','m2',0,'r2',1,'h2','v',0,1,'c2',2,1,0)`;
    yield* sql`INSERT INTO sh_vector_jobs(operation_id,generation,record_id,record_version,content_hash,kind) VALUES ('op1','g','r1',2,'c1','DELETE'),('op2','g','r2',2,'c2','DELETE')`;
    let failFirst = true;
    const observed: string[] = [];
    const worker = Worker.VectorWorker.of({
      request: (_operation, payload) => {
        const request = payload as {
          generation: string;
          operationId: string;
          records: Array<{ recordId: string; recordVersion: number; contentHash: string }>;
        };
        observed.push(request.operationId);
        if (request.operationId === "op1" && failFirst)
          return Effect.fail(new Worker.VectorWorkerError({ message: "unavailable" }));
        return Effect.succeed({
          generation: request.generation,
          operationId: request.operationId,
          modelDigest: "model",
          records: [{ ...request.records[0]!, status: "deleted" }],
        });
      },
    });
    const run = () =>
      Coordinator.processOne("e").pipe(
        Effect.provideService(Adapter.NativeAdapter, {} as Adapter.NativeAdapter["Service"]),
        Effect.provideService(Worker.VectorWorker, worker),
      );
    assert.equal((yield* run()).state, "RETRY");
    assert.equal((yield* run()).state, "ACKNOWLEDGED");
    assert.equal((yield* run()).state, "DEFERRED");
    failFirst = false;
    yield* TestClock.adjust("15 seconds");
    assert.equal((yield* run()).state, "ACKNOWLEDGED");
    assert.deepEqual(observed, ["op1", "op2", "op1"]);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
