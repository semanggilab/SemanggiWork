// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Store from "./VectorIndexStore.ts";
import * as Worker from "./VectorWorker.ts";

const encodeMessage = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
);

interface Pending {
  readonly attempts: number;
  readonly operation_id: string;
  readonly generation: string;
  readonly model_digest: string;
  readonly record_id: string;
  readonly record_version: number;
  readonly content_hash: string;
  readonly kind: "UPSERT" | "DELETE";
  readonly thread_id: string;
  readonly message_id: string;
  readonly source_sequence: number;
  readonly source_hash: string;
  readonly start_offset: number;
  readonly end_offset: number;
  readonly admission_revision: number;
}

export class VectorCoordinatorConflict extends Schema.TaggedError<VectorCoordinatorConflict>()(
  "VectorCoordinatorConflict",
  { message: Schema.String },
) {}

function validBatchAck(value: unknown, jobs: ReadonlyArray<Pending>, operationId: string): boolean {
  const first = jobs[0];
  if (
    !first ||
    typeof value !== "object" ||
    value === null ||
    !("generation" in value) ||
    !("operationId" in value) ||
    !("modelDigest" in value) ||
    !("records" in value) ||
    value.generation !== first.generation ||
    value.operationId !== operationId ||
    value.modelDigest !== first.model_digest ||
    !Array.isArray(value.records) ||
    value.records.length !== jobs.length
  )
    return false;
  const acknowledged = new Map<string, unknown>();
  for (const record of value.records as ReadonlyArray<unknown>) {
    if (typeof record !== "object" || record === null || !("recordId" in record)) return false;
    if (acknowledged.has(String(record.recordId))) return false;
    acknowledged.set(String(record.recordId), record);
  }
  return jobs.every((job) => {
    const record = acknowledged.get(job.record_id);
    return (
      typeof record === "object" &&
      record !== null &&
      "recordVersion" in record &&
      "contentHash" in record &&
      "status" in record &&
      record.recordVersion === job.record_version &&
      record.contentHash === job.content_hash &&
      record.status === (job.kind === "UPSERT" ? "applied" : "deleted")
    );
  });
}

const invalidate = Effect.fn("semanggi.vectorIndex.invalidate")(function* (
  job: Pending,
  environmentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const operationId = NodeCrypto.randomUUID();
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE sh_vector_chunks SET deleted=1,record_version=record_version+1,
      source_sequence=COALESCE((SELECT source_sequence FROM sh_message_projection m WHERE m.environment_id=sh_vector_chunks.environment_id AND m.thread_id=sh_vector_chunks.thread_id AND m.message_id=sh_vector_chunks.message_id),source_sequence),
      source_hash=COALESCE((SELECT content_hash FROM sh_message_projection m WHERE m.environment_id=sh_vector_chunks.environment_id AND m.thread_id=sh_vector_chunks.thread_id AND m.message_id=sh_vector_chunks.message_id),source_hash)
      WHERE environment_id=${environmentId} AND generation=${job.generation} AND record_id=${job.record_id} AND deleted=0
        AND record_version=${job.record_version} AND EXISTS (SELECT 1 FROM sh_vector_jobs j WHERE j.operation_id=${job.operation_id} AND j.record_version=${job.record_version})`;
      yield* sql`UPDATE sh_vector_jobs SET operation_id=${operationId},kind='DELETE',record_version=record_version+1,attempts=0,retry_at_ms=0
      WHERE operation_id=${job.operation_id} AND record_version=${job.record_version}
      AND EXISTS (SELECT 1 FROM sh_vector_chunks c WHERE c.generation=sh_vector_jobs.generation AND c.record_id=sh_vector_jobs.record_id AND c.deleted=1 AND c.record_version=sh_vector_jobs.record_version+1)`;
    }),
  );
});

const defer = Effect.fn("semanggi.vectorIndex.defer")(function* (job: Pending) {
  const sql = yield* SqlClient.SqlClient;
  const retryAt =
    (yield* Clock.currentTimeMillis) + Math.min(15_000 * 2 ** Math.min(job.attempts, 5), 300_000);
  yield* sql`UPDATE sh_vector_jobs SET attempts=attempts+1,retry_at_ms=${retryAt} WHERE operation_id=${job.operation_id}`;
});

const prepareUpsert = Effect.fn("semanggi.vectorIndex.prepareUpsert")(function* (
  job: Pending,
  environmentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const native = yield* Adapter.NativeAdapter;
  const snapshot = yield* native.readThread(ThreadId.make(job.thread_id)).pipe(Effect.result);
  if (Result.isFailure(snapshot) || snapshot.success.snapshotSequence < job.source_sequence) {
    yield* defer(job);
    return { state: "RETRY" as const };
  }
  const projection = snapshot.success.projection;
  const message = projection.messages.find((item) => item.id === job.message_id);
  const visible = projection.visibleTurnItems.some(
    ({ sourceThreadId, item }) =>
      sourceThreadId === job.thread_id &&
      (item.type === "user_message" || item.type === "assistant_message") &&
      item.messageId === job.message_id,
  );
  const current = yield* sql<{ ok: number }>`SELECT 1 AS ok FROM sh_vector_jobs j
      JOIN sh_vector_chunks c ON c.generation=j.generation AND c.record_id=j.record_id
      JOIN sh_message_projection m ON m.environment_id=c.environment_id AND m.thread_id=c.thread_id AND m.message_id=c.message_id
      JOIN sh_native_projection p ON p.environment_id=c.environment_id AND p.thread_id=c.thread_id
      JOIN sh_source_admissions a ON a.environment_id=c.environment_id AND a.thread_id=c.thread_id AND a.message_id=c.message_id
      JOIN sh_thread_bindings b ON b.environment_id=c.environment_id AND b.t3_thread_id=c.thread_id AND b.binding_state='bound'
      JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects project ON project.id=s.project_id
      WHERE j.operation_id=${job.operation_id} AND j.record_version=${job.record_version} AND j.kind='UPSERT'
      AND c.deleted=0 AND c.record_version=j.record_version AND c.content_hash=j.content_hash
      AND m.source_sequence=c.source_sequence AND m.content_hash=c.source_hash AND m.deleted=0 AND p.deleted=0
      AND a.state='allowed' AND a.revision=c.admission_revision AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash
      AND a.project_id=s.project_id AND project.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')`;
  if (
    !current.length ||
    !message ||
    !visible ||
    projection.thread.id !== job.thread_id ||
    projection.thread.deletedAt !== null ||
    snapshot.success.snapshotSequence !== job.source_sequence ||
    NodeCrypto.createHash("sha256").update(encodeMessage(message)).digest("hex") !== job.source_hash
  ) {
    yield* invalidate(job, environmentId);
    return { state: "STALE" as const };
  }
  const text = message.text.slice(job.start_offset, job.end_offset);
  if (!text || NodeCrypto.createHash("sha256").update(text).digest("hex") !== job.content_hash) {
    yield* invalidate(job, environmentId);
    return { state: "STALE" as const };
  }
  return { state: "READY" as const, text };
});

const MAX_BATCH = 32;

/** Sends up to `max` due jobs of one kind and generation in one worker request, acknowledging each record. */
export const processBatch = Effect.fn("semanggi.vectorIndex.processBatch")(function* (
  environmentId: string,
  max: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const worker = yield* Worker.VectorWorker;
  if (!environmentId.trim() || !Number.isSafeInteger(max) || max < 1 || max > MAX_BATCH)
    return yield* new VectorCoordinatorConflict({ message: "Invalid batch request." });
  const now = yield* Clock.currentTimeMillis;
  const due =
    yield* sql<Pending>`SELECT j.attempts,j.operation_id,j.generation,g.model_digest,j.record_id,j.record_version,
    j.content_hash,j.kind,c.thread_id,c.message_id,c.source_sequence,c.source_hash,c.start_offset,c.end_offset,c.admission_revision
    FROM sh_vector_jobs j JOIN sh_vector_generations g ON g.generation=j.generation
    JOIN sh_vector_chunks c ON c.generation=j.generation AND c.record_id=j.record_id
    WHERE c.environment_id=${environmentId} AND j.retry_at_ms<=${now} ORDER BY j.rowid LIMIT ${max * 4}`;
  const first = due[0];
  if (!first) {
    const delayed = yield* sql<{
      pending: number;
    }>`SELECT COUNT(*) AS pending FROM sh_vector_jobs j JOIN sh_vector_chunks c ON c.generation=j.generation AND c.record_id=j.record_id WHERE c.environment_id=${environmentId}`;
    return { state: delayed[0]?.pending ? ("DEFERRED" as const) : ("EMPTY" as const), count: 0 };
  }
  const group = due
    .filter((job) => job.kind === first.kind && job.generation === first.generation)
    .slice(0, max);
  const ready: Array<{ job: Pending; text: string | undefined }> = [];
  let retried = 0;
  let stale = 0;
  for (const job of group) {
    if (job.kind === "DELETE") {
      ready.push({ job, text: undefined });
      continue;
    }
    const prepared = yield* prepareUpsert(job, environmentId);
    if (prepared.state === "READY") ready.push({ job, text: prepared.text });
    else if (prepared.state === "RETRY") retried += 1;
    else stale += 1;
  }
  if (!ready.length) return { state: retried ? ("RETRY" as const) : ("STALE" as const), count: 0 };
  const jobs = ready.map((entry) => entry.job);
  const operationId =
    jobs.length === 1
      ? jobs[0]!.operation_id
      : NodeCrypto.createHash("sha256")
          .update(jobs.map((job) => job.operation_id).join("\n"))
          .digest("hex");
  const payload = {
    generation: first.generation,
    operationId,
    ...(first.kind === "UPSERT" ? { modelDigest: first.model_digest } : {}),
    records: ready.map(({ job, text }) => ({
      recordId: job.record_id,
      recordVersion: job.record_version,
      contentHash: job.content_hash,
      ...(text === undefined ? {} : { text }),
    })),
  };
  const response = yield* worker
    .request(first.kind === "UPSERT" ? "embedUpsertBatch" : "deleteBatch", payload)
    .pipe(Effect.result);
  if (Result.isFailure(response)) {
    for (const job of jobs) yield* defer(job);
    return { state: "RETRY" as const, count: 0 };
  }
  if (!validBatchAck(response.success, jobs, operationId)) {
    for (const job of jobs) yield* defer(job);
    return yield* new VectorCoordinatorConflict({
      message: "Vector acknowledgement does not match the pending operation.",
    });
  }
  let accepted = 0;
  for (const job of jobs) {
    const ok = yield* Store.acknowledge({
      operationId: job.operation_id,
      generation: job.generation,
      modelDigest: job.model_digest,
      recordId: job.record_id,
      recordVersion: job.record_version,
      contentHash: job.content_hash,
      kind: job.kind,
    });
    if (ok) accepted += 1;
  }
  return { state: accepted ? ("ACKNOWLEDGED" as const) : ("STALE" as const), count: accepted };
});

export const processOne = Effect.fn("semanggi.vectorIndex.processOne")(function* (
  environmentId: string,
) {
  const result = yield* processBatch(environmentId, 1);
  return { state: result.state };
});
