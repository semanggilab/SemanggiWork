// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Worker from "./VectorWorker.ts";

const encodeMessage = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ConversationMessage)),
);

export class SemanticSearchError extends Schema.TaggedError<SemanticSearchError>()(
  "SemanticSearchError",
  {
    message: Schema.String,
  },
) {}

interface Candidate {
  readonly record_id: string;
  readonly record_version: number;
  readonly content_hash: string;
  readonly source_sequence: number;
  readonly source_hash: string;
  readonly thread_id: string;
  readonly message_id: string;
  readonly session_id: string;
  readonly project_id: string;
  readonly mode: "work" | "code";
  readonly title: string;
}

export const search = Effect.fn("semanggi.semanticSearch.search")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly query: string;
  readonly limit: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const native = yield* Adapter.NativeAdapter;
  const worker = yield* Worker.VectorWorker;
  if (
    !input.environmentId.trim() ||
    (input.projectId !== null && !input.projectId.trim()) ||
    !input.query.trim() ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 50
  ) {
    return yield* new SemanticSearchError({ message: "Invalid semantic search scope." });
  }
  const active = yield* sql<{
    generation: string;
    model_digest: string;
  }>`SELECT active.generation,g.model_digest
    FROM sh_vector_active_generation active JOIN sh_vector_generations g ON g.generation=active.generation
    JOIN sh_ingestion_checkpoints cp ON cp.environment_id=active.environment_id
    WHERE active.environment_id=${input.environmentId} AND cp.state='LIVE' AND cp.cursor>=cp.high_water`;
  if (!active[0]) return { state: "unavailable" as const, matches: [] };
  const { generation, model_digest: modelDigest } = active[0];
  const candidates =
    yield* sql<Candidate>`SELECT c.record_id,c.record_version,c.content_hash,c.source_sequence,c.source_hash,
    c.thread_id,c.message_id,s.id AS session_id,s.project_id,s.mode,n.title
    FROM sh_vector_chunks c JOIN sh_message_projection m ON m.environment_id=c.environment_id AND m.thread_id=c.thread_id AND m.message_id=c.message_id
    JOIN sh_native_projection n ON n.environment_id=c.environment_id AND n.thread_id=c.thread_id
    JOIN sh_source_admissions a ON a.environment_id=c.environment_id AND a.thread_id=c.thread_id AND a.message_id=c.message_id
    JOIN sh_thread_bindings b ON b.environment_id=c.environment_id AND b.t3_thread_id=c.thread_id AND b.binding_state='bound'
    JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects p ON p.id=s.project_id
    JOIN sh_vector_source_state source_state ON source_state.generation=c.generation AND source_state.environment_id=c.environment_id AND source_state.thread_id=c.thread_id AND source_state.message_id=c.message_id
    JOIN sh_ingestion_checkpoints checkpoint ON checkpoint.environment_id=c.environment_id AND checkpoint.state='LIVE' AND checkpoint.cursor>=checkpoint.high_water AND checkpoint.cursor>=c.source_sequence
    WHERE c.environment_id=${input.environmentId} AND c.generation=${generation} AND c.deleted=0 AND m.deleted=0 AND n.deleted=0
    AND (${input.projectId} IS NULL OR s.project_id=${input.projectId}) AND p.archived_at IS NULL AND a.project_id=s.project_id
    AND a.state='allowed' AND a.revision=c.admission_revision AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash
    AND c.source_sequence=m.source_sequence AND c.source_hash=m.content_hash
    AND source_state.source_sequence=m.source_sequence AND source_state.source_hash=m.content_hash AND source_state.admission_revision=a.revision
    AND NOT EXISTS (SELECT 1 FROM sh_thread_refresh_queue q WHERE q.environment_id=c.environment_id AND q.thread_id=c.thread_id)
    AND NOT EXISTS (SELECT 1 FROM sh_vector_jobs j WHERE j.generation=c.generation AND j.record_id=c.record_id)
    AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')
    ORDER BY c.record_id`;
  if (!candidates.length) return { state: "available" as const, matches: [] };
  const byId = new Map(candidates.map((candidate) => [candidate.record_id, candidate]));
  const hits: Array<{ candidate: Candidate; distance: number }> = [];
  const queryLimit = 100;
  let truncated = false;
  for (let offset = 0; offset < candidates.length; offset += 4096) {
    const batch = candidates.slice(offset, offset + 4096);
    const ids = new Set(batch.map((candidate) => candidate.record_id));
    const response = yield* worker.request("search", {
      generation,
      modelDigest,
      query: input.query,
      limit: queryLimit,
      allowedRecordIds: [...ids],
    });
    if (
      typeof response !== "object" ||
      response === null ||
      !("generation" in response) ||
      !("modelDigest" in response) ||
      !("records" in response) ||
      response.generation !== generation ||
      response.modelDigest !== modelDigest ||
      !Array.isArray(response.records) ||
      response.records.length > queryLimit
    )
      return yield* new SemanticSearchError({ message: "Invalid semantic worker response." });
    if (response.records.length === queryLimit) truncated = true;
    const seen = new Set<string>();
    for (const raw of response.records as unknown[]) {
      if (
        typeof raw !== "object" ||
        raw === null ||
        !("recordId" in raw) ||
        !("recordVersion" in raw) ||
        !("contentHash" in raw) ||
        !("distance" in raw) ||
        typeof raw.recordId !== "string" ||
        !ids.has(raw.recordId) ||
        seen.has(raw.recordId) ||
        typeof raw.distance !== "number" ||
        !Number.isFinite(raw.distance)
      )
        return yield* new SemanticSearchError({ message: "Invalid semantic worker response." });
      const candidate = byId.get(raw.recordId)!;
      if (
        raw.recordVersion !== candidate.record_version ||
        raw.contentHash !== candidate.content_hash
      )
        return yield* new SemanticSearchError({ message: "Invalid semantic worker response." });
      seen.add(raw.recordId);
      hits.push({ candidate, distance: raw.distance });
    }
  }
  hits.sort(
    (a, b) => a.distance - b.distance || a.candidate.record_id.localeCompare(b.candidate.record_id),
  );
  const matches: Array<{
    environmentId: string;
    projectId: string;
    sessionId: string;
    threadId: string;
    sourceId: string;
    mode: "work" | "code";
    title: string;
    distance: number;
  }> = [];
  let partial = false;
  const seenSources = new Set<string>();
  for (const hit of hits) {
    if (matches.length >= input.limit) break;
    const candidate = hit.candidate;
    const sourceKey = `${candidate.session_id}\u0000${candidate.message_id}`;
    if (seenSources.has(sourceKey)) continue;
    const snapshot = yield* native
      .readThread(ThreadId.make(candidate.thread_id))
      .pipe(Effect.result);
    if (Result.isFailure(snapshot)) {
      partial = true;
      continue;
    }
    const projection = snapshot.success.projection;
    const message = projection.messages.find((item) => item.id === candidate.message_id);
    const visible = projection.visibleTurnItems.some(
      ({ sourceThreadId, item }) =>
        sourceThreadId === candidate.thread_id &&
        (item.type === "user_message" || item.type === "assistant_message") &&
        item.messageId === candidate.message_id,
    );
    if (
      !message ||
      !visible ||
      projection.thread.id !== candidate.thread_id ||
      projection.thread.deletedAt !== null ||
      snapshot.success.snapshotSequence !== candidate.source_sequence ||
      NodeCrypto.createHash("sha256").update(encodeMessage(message)).digest("hex") !==
        candidate.source_hash
    ) {
      partial = true;
      continue;
    }
    const stillCurrent = yield* sql<{ ok: number }>`SELECT 1 AS ok FROM sh_vector_chunks c
      JOIN sh_vector_active_generation active ON active.environment_id=c.environment_id AND active.generation=c.generation
      JOIN sh_ingestion_checkpoints cp ON cp.environment_id=c.environment_id AND cp.state='LIVE' AND cp.cursor>=cp.high_water AND cp.cursor>=c.source_sequence
      JOIN sh_message_projection m ON m.environment_id=c.environment_id AND m.thread_id=c.thread_id AND m.message_id=c.message_id
      JOIN sh_native_projection n ON n.environment_id=c.environment_id AND n.thread_id=c.thread_id
      JOIN sh_source_admissions a ON a.environment_id=c.environment_id AND a.thread_id=c.thread_id AND a.message_id=c.message_id
      JOIN sh_thread_bindings b ON b.environment_id=c.environment_id AND b.t3_thread_id=c.thread_id AND b.binding_state='bound'
      JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects p ON p.id=s.project_id
      WHERE c.environment_id=${input.environmentId} AND c.generation=${generation} AND c.record_id=${candidate.record_id}
      AND c.record_version=${candidate.record_version} AND c.content_hash=${candidate.content_hash} AND c.deleted=0
      AND c.source_sequence=m.source_sequence AND c.source_hash=m.content_hash AND m.deleted=0 AND n.deleted=0
      AND a.state='allowed' AND a.revision=c.admission_revision AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash
      AND s.id=${candidate.session_id} AND s.project_id=${candidate.project_id} AND a.project_id=s.project_id AND s.mode=${candidate.mode} AND p.archived_at IS NULL
      AND (${input.projectId} IS NULL OR s.project_id=${input.projectId})
      AND NOT EXISTS (SELECT 1 FROM sh_thread_refresh_queue q WHERE q.environment_id=c.environment_id AND q.thread_id=c.thread_id)
      AND NOT EXISTS (SELECT 1 FROM sh_vector_jobs j WHERE j.generation=c.generation AND j.record_id=c.record_id)
      AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')`;
    if (!stillCurrent.length) {
      partial = true;
      continue;
    }
    seenSources.add(sourceKey);
    matches.push({
      environmentId: input.environmentId,
      projectId: candidate.project_id,
      sessionId: candidate.session_id,
      threadId: candidate.thread_id,
      sourceId: candidate.message_id,
      mode: candidate.mode,
      title: projection.thread.title,
      distance: hit.distance,
    });
  }
  return {
    state:
      partial || (truncated && matches.length < input.limit)
        ? ("partial" as const)
        : ("available" as const),
    matches,
  };
});
