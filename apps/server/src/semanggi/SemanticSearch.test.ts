// @effect-diagnostics nodeBuiltinImport:off schemaSyncInEffect:off
import * as NodeCrypto from "node:crypto";
import { MessageId, ThreadId, OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Admission from "./SourceAdmission.ts";
import * as Search from "./SemanticSearch.ts";
import * as Store from "./VectorIndexStore.ts";
import * as Storage from "./Storage.ts";
import * as Worker from "./VectorWorker.ts";

it.effect("scopes vector candidates before ranking and rejects redaction during search", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const encode = Schema.encodeSync(
      Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
    );
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p'),('q','Q','q')`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p','work'),('s2','q','code')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','e','t1','bound'),('s2','e','t2','bound')`;
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t1',1,'One',0),('e','t2',1,'Two',0)`;
    const messages = ["1", "2"].map((id) => ({
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: MessageId.make(`m${id}`),
      threadId: ThreadId.make(`t${id}`),
      runId: null,
      nodeId: null,
      role: "user" as const,
      text: `message ${id}`,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    }));
    for (const message of messages) {
      const encodedMessage = encode(message);
      const sourceHash = NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex");
      yield* sql`INSERT INTO sh_message_projection VALUES ('e',${message.threadId},${message.id},1,'user',${sourceHash},0)`;
      const scope = {
        environmentId: "e",
        projectId: message.threadId === "t1" ? "p" : "q",
        threadId: message.threadId,
        messageId: message.id,
      };
      yield* Admission.setAdmission({ ...scope, state: "allowed", expectedRevision: null });
      yield* Store.stageSource({
        generation: "g",
        modelDigest: "model",
        environmentId: "e",
        threadId: message.threadId,
        messageId: message.id,
        sourceSequence: 1,
        sourceHash,
        source: { admission: "allowed", encodedMessage },
      });
    }
    const jobs = yield* sql<{
      operation_id: string;
      record_id: string;
      record_version: number;
      content_hash: string;
    }>`SELECT * FROM sh_vector_jobs`;
    for (const job of jobs)
      assert.isTrue(
        yield* Store.acknowledge({
          operationId: job.operation_id,
          generation: "g",
          modelDigest: "model",
          recordId: job.record_id,
          recordVersion: job.record_version,
          contentHash: job.content_hash,
          kind: "UPSERT",
        }),
      );
    yield* sql`INSERT INTO sh_ingestion_checkpoints(environment_id,cursor,high_water,state) VALUES ('e',1,1,'LIVE')`;
    yield* Store.activateGeneration({ environmentId: "e", generation: "g", modelDigest: "model" });
    const rows = yield* sql<{
      record_id: string;
      record_version: number;
      content_hash: string;
      thread_id: string;
    }>`SELECT record_id,record_version,content_hash,thread_id FROM sh_vector_chunks`;
    const p = rows.find((row) => row.thread_id === "t1")!;
    let redact = false;
    const worker = Worker.VectorWorker.of({
      request: (_operation, payload) =>
        Effect.gen(function* () {
          const request = payload as {
            generation: string;
            modelDigest: string;
            allowedRecordIds: string[];
          };
          assert.deepEqual(request.allowedRecordIds, [p.record_id]);
          if (redact)
            yield* Admission.setAdmission({
              environmentId: "e",
              projectId: "p",
              threadId: "t1",
              messageId: "m1",
              expectedRevision: 1,
              state: "redacted",
            }).pipe(Effect.orDie);
          return {
            generation: request.generation,
            modelDigest: request.modelDigest,
            records: [
              {
                recordId: p.record_id,
                recordVersion: p.record_version,
                contentHash: p.content_hash,
                distance: 0.1,
              },
            ],
          };
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    });
    const adapter = {
      readThread: (id: string) =>
        Effect.succeed({
          snapshotSequence: 1,
          projection: {
            thread: { id, title: id === "t1" ? "One" : "Two", deletedAt: null },
            messages,
            visibleTurnItems: messages.map((m) => ({
              sourceThreadId: m.threadId,
              item: { type: "user_message", messageId: m.id },
            })),
          },
        }),
    } as unknown as Adapter.NativeAdapter["Service"];
    const run = () =>
      Search.search({ environmentId: "e", projectId: "p", query: "message", limit: 10 }).pipe(
        Effect.provideService(Adapter.NativeAdapter, adapter),
        Effect.provideService(Worker.VectorWorker, worker),
      );
    const first = yield* run();
    assert.equal(first.state, "available");
    assert.deepEqual(
      first.matches.map((hit) => hit.sessionId),
      ["s1"],
    );
    redact = true;
    const second = yield* run();
    assert.equal(second.state, "partial");
    assert.deepEqual(second.matches, []);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
