// @effect-diagnostics nodeBuiltinImport:off schemaSyncInEffect:off
import * as NodeCrypto from "node:crypto";
import { MessageId, ThreadId, OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as HybridSearch from "./HybridSearch.ts";
import * as Runner from "./IndexRunner.ts";
import * as Admission from "./SourceAdmission.ts";
import * as Storage from "./Storage.ts";
import * as VectorWorker from "./VectorWorker.ts";

it.effect(
  "indexes allowed sources, keeps lexical results when the worker fails, and drops redacted hits",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const encode = Schema.encodeSync(
        Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
      );
      yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p')`;
      yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p','work')`;
      yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','e','t1','bound')`;
      yield* sql`INSERT INTO sh_native_projection VALUES ('e','t1',1,'One',0)`;
      const message = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: MessageId.make("m1"),
        threadId: ThreadId.make("t1"),
        runId: null,
        nodeId: null,
        role: "user" as const,
        text: "quarterly budget review",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      };
      const encoded = encode(message);
      const hash = NodeCrypto.createHash("sha256").update(encoded).digest("hex");
      yield* sql`INSERT INTO sh_message_projection VALUES ('e','t1','m1',1,'user',${hash},0)`;
      yield* sql`INSERT INTO sh_ingestion_checkpoints(environment_id,cursor,high_water,state) VALUES ('e',1,1,'LIVE')`;
      const scope = { environmentId: "e", projectId: "p", threadId: "t1", messageId: "m1" };
      yield* Admission.setAdmission({ ...scope, state: "allowed", expectedRevision: null });

      const adapter = {
        searchThreads: () =>
          Effect.succeed({
            matches: [{ threadId: "t1", projectId: "native", title: "One", source: "title" }],
          }),
        readThread: () =>
          Effect.succeed({
            snapshotSequence: 1,
            projection: {
              thread: { id: "t1", title: "One", deletedAt: null },
              messages: [message],
              visibleTurnItems: [
                { sourceThreadId: "t1", item: { type: "user_message", messageId: "m1" } },
              ],
            },
          }),
      } as unknown as Adapter.NativeAdapter["Service"];

      const upserts: string[] = [];
      let healthy = true;
      const worker = VectorWorker.VectorWorker.of({
        request: (operation, payload) =>
          Effect.gen(function* () {
            if (!healthy) return yield* new VectorWorker.VectorWorkerError({ message: "down" });
            const request = payload as {
              generation: string;
              operationId: string;
              modelDigest?: string;
              records: Array<{ recordId: string; recordVersion: number; contentHash: string }>;
              allowedRecordIds?: string[];
            };
            if (operation === "search") {
              const ids = request.allowedRecordIds ?? [];
              const rows = yield* sql<{
                record_id: string;
                record_version: number;
                content_hash: string;
              }>`
              SELECT record_id,record_version,content_hash FROM sh_vector_chunks WHERE deleted=0`;
              return {
                generation: request.generation,
                modelDigest: request.modelDigest,
                records: rows
                  .filter((row) => ids.includes(row.record_id))
                  .map((row) => ({
                    recordId: row.record_id,
                    recordVersion: row.record_version,
                    contentHash: row.content_hash,
                    distance: 0.1,
                  })),
              };
            }
            const [record] = request.records;
            if (operation === "embedUpsertBatch" && record) upserts.push(record.recordId);
            return {
              generation: request.generation,
              operationId: request.operationId,
              modelDigest: request.modelDigest ?? "model",
              records: [{ ...record, status: operation === "deleteBatch" ? "deleted" : "applied" }],
            };
          }).pipe(
            Effect.catchTags({ SqlError: (error) => Effect.die(error) }),
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
      });
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(Adapter.NativeAdapter, adapter),
          Effect.provideService(VectorWorker.VectorWorker, worker),
        );
      const search = () =>
        provide(
          HybridSearch.search({ environmentId: "e", projectId: "p", query: "budget", limit: 5 }),
        );

      const first = yield* provide(
        Runner.runOnce({ environmentId: "e", generation: "g", modelDigest: "model", maxJobs: 10 }),
      );
      assert.deepEqual([first.staged, first.state, first.active], [1, "EMPTY", true]);
      assert.equal(upserts.length, 1);
      const again = yield* provide(
        Runner.runOnce({ environmentId: "e", generation: "g", modelDigest: "model", maxJobs: 10 }),
      );
      assert.equal(again.staged, 0);
      assert.equal(upserts.length, 1);

      const live = yield* search();
      assert.equal(live.semanticState, "available");
      assert.isTrue(live.matches.some((hit) => hit.messageId === "m1"));

      healthy = false;
      const degraded = yield* search();
      assert.equal(degraded.semanticState, "unavailable");
      assert.isAbove(degraded.matches.length, 0);

      healthy = true;
      yield* Admission.setAdmission({ ...scope, state: "redacted", expectedRevision: 1 });
      const after = yield* search();
      assert.deepEqual(
        after.matches.filter((hit) => hit.source === "semantic"),
        [],
      );
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("sends due jobs as one bounded worker request and acknowledges every record", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const encode = Schema.encodeSync(
      Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
    );
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p')`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p','work')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','e','t1','bound')`;
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t1',1,'One',0)`;
    yield* sql`INSERT INTO sh_ingestion_checkpoints(environment_id,cursor,high_water,state) VALUES ('e',1,1,'LIVE')`;
    const messages = ["a", "b", "c"].map((id) => ({
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: MessageId.make(`m-${id}`),
      threadId: ThreadId.make("t1"),
      runId: null,
      nodeId: null,
      role: "user" as const,
      text: `note ${id}`,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    }));
    for (const message of messages) {
      const hash = NodeCrypto.createHash("sha256").update(encode(message)).digest("hex");
      yield* sql`INSERT INTO sh_message_projection VALUES ('e','t1',${message.id},1,'user',${hash},0)`;
      yield* Admission.setAdmission({
        environmentId: "e",
        projectId: "p",
        threadId: "t1",
        messageId: message.id,
        state: "allowed",
        expectedRevision: null,
      });
    }
    const adapter = {
      readThread: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projection: {
            thread: { id: "t1", title: "One", deletedAt: null },
            messages,
            visibleTurnItems: messages.map((m) => ({
              sourceThreadId: "t1",
              item: { type: "user_message", messageId: m.id },
            })),
          },
        }),
    } as unknown as Adapter.NativeAdapter["Service"];
    const requests: number[] = [];
    const worker = VectorWorker.VectorWorker.of({
      request: (_operation, payload) =>
        Effect.sync(() => {
          const request = payload as {
            generation: string;
            operationId: string;
            modelDigest: string;
            records: Array<{ recordId: string; recordVersion: number; contentHash: string }>;
          };
          requests.push(request.records.length);
          return {
            generation: request.generation,
            operationId: request.operationId,
            modelDigest: request.modelDigest,
            records: request.records.map((record) => ({ ...record, status: "applied" })),
          };
        }),
    });
    const result = yield* Runner.runOnce({
      environmentId: "e",
      generation: "g",
      modelDigest: "model",
      maxJobs: 32,
    }).pipe(
      Effect.provideService(Adapter.NativeAdapter, adapter),
      Effect.provideService(VectorWorker.VectorWorker, worker),
    );
    assert.deepEqual(requests, [3]);
    assert.deepEqual(
      [result.staged, result.processed, result.state, result.active],
      [3, 3, "EMPTY", true],
    );
    assert.equal((yield* sql`SELECT 1 FROM sh_vector_jobs`).length, 0);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
