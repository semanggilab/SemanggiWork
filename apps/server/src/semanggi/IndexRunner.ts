// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Coordinator from "./VectorIndexCoordinator.ts";
import * as Store from "./VectorIndexStore.ts";
import * as Worker from "./VectorWorker.ts";

const encodeMessage = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
);

interface Unstaged {
  readonly thread_id: string;
  readonly message_id: string;
  readonly source_sequence: number;
  readonly content_hash: string;
}

/** Stages allowed sources whose current revision is not yet in the queue, one message per native read. */
const stageAllowed = Effect.fn("semanggi.indexRunner.stageAllowed")(function* (input: {
  readonly environmentId: string;
  readonly generation: string;
  readonly modelDigest: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const native = yield* Adapter.NativeAdapter;
  const pending =
    yield* sql<Unstaged>`SELECT a.thread_id,a.message_id,a.source_sequence,a.source_hash AS content_hash
    FROM sh_source_admissions a JOIN sh_message_projection m ON m.environment_id=a.environment_id AND m.thread_id=a.thread_id AND m.message_id=a.message_id
    WHERE a.environment_id=${input.environmentId} AND a.state='allowed' AND m.deleted=0
      AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash
      AND NOT EXISTS (SELECT 1 FROM sh_vector_source_state s WHERE s.generation=${input.generation}
        AND s.environment_id=a.environment_id AND s.thread_id=a.thread_id AND s.message_id=a.message_id
        AND s.source_sequence=a.source_sequence AND s.source_hash=a.source_hash AND s.admission_revision=a.revision)
    ORDER BY a.thread_id,a.message_id`;
  let staged = 0;
  let skipped = 0;
  for (const source of pending) {
    const snapshot = yield* native.readThread(ThreadId.make(source.thread_id)).pipe(Effect.result);
    const message = Result.isSuccess(snapshot)
      ? snapshot.success.projection.messages.find((item) => item.id === source.message_id)
      : undefined;
    if (
      !message ||
      !Result.isSuccess(snapshot) ||
      snapshot.success.snapshotSequence !== source.source_sequence
    ) {
      skipped += 1;
      continue;
    }
    const encodedMessage = encodeMessage(message);
    if (
      NodeCrypto.createHash("sha256").update(encodedMessage).digest("hex") !== source.content_hash
    ) {
      skipped += 1;
      continue;
    }
    const result = yield* Store.stageSource({
      generation: input.generation,
      modelDigest: input.modelDigest,
      environmentId: input.environmentId,
      threadId: source.thread_id,
      messageId: source.message_id,
      sourceSequence: source.source_sequence,
      sourceHash: source.content_hash,
      source: { admission: "allowed", encodedMessage },
    }).pipe(Effect.result);
    if (Result.isSuccess(result)) staged += 1;
    else skipped += 1;
  }
  return { staged, skipped };
});

// The worker is serial, so a search waits for the batch in flight; 8 keeps that wait under the 500 ms target.
const INDEX_BATCH = 8;

/** Processes queued jobs until the queue is empty, deferred, or the bound is reached. */
const drain = Effect.fn("semanggi.indexRunner.drain")(function* (
  environmentId: string,
  maxJobs: number,
) {
  let processed = 0;
  for (;;) {
    if (processed >= maxJobs) return { state: "BOUNDED" as const, processed };
    const step = yield* Coordinator.processBatch(
      environmentId,
      Math.min(INDEX_BATCH, maxJobs - processed),
    );
    if (step.state === "EMPTY" || step.state === "DEFERRED" || step.state === "RETRY")
      return { state: step.state, processed };
    processed += Math.max(step.count, 1);
  }
});

/** One indexing pass: stage, drain, and activate the generation once the index is caught up. */
export const runOnce = Effect.fn("semanggi.indexRunner.runOnce")(function* (input: {
  readonly environmentId: string;
  readonly generation: string;
  readonly modelDigest: string;
  readonly maxJobs: number;
}) {
  yield* Worker.VectorWorker;
  const staged = yield* stageAllowed(input);
  const drained = yield* drain(input.environmentId, input.maxJobs);
  const activated =
    drained.state === "EMPTY"
      ? yield* Store.activateGeneration(input).pipe(Effect.result)
      : undefined;
  return { ...staged, ...drained, active: activated !== undefined && Result.isSuccess(activated) };
});
