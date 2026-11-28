// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { CHUNKER_VERSION, projectAllowedChunks } from "./AllowedChunks.ts";

const decodeJsonMessage = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export class VectorIndexConflict extends Schema.TaggedError<VectorIndexConflict>()(
  "VectorIndexConflict",
  { message: Schema.String },
) {}

interface StageInput {
  readonly generation: string;
  readonly modelDigest: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly sourceSequence: number;
  readonly sourceHash: string;
  readonly source:
    | { readonly admission: "allowed"; readonly encodedMessage: string }
    | { readonly admission: "redacted" | "excluded" | "secret" };
}

interface ChunkRow {
  readonly ordinal: number;
  readonly source_sequence: number;
  readonly admission_revision: number;
  readonly record_id: string;
  readonly content_hash: string;
  readonly start_offset: number;
  readonly end_offset: number;
  readonly chunker_version: string;
  readonly record_version: number;
  readonly deleted: number;
}

const recordId = (input: StageInput, ordinal: number) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([input.environmentId, input.threadId, input.messageId, ordinal]))
    .digest("hex");

export const stageSource = Effect.fn("semanggi.vectorIndex.stageSource")(function* (
  input: StageInput,
) {
  const sql = yield* SqlClient.SqlClient;
  if (
    !input.generation ||
    !input.modelDigest ||
    input.modelDigest === "legacy-unverified" ||
    !input.environmentId ||
    !input.threadId ||
    !input.messageId ||
    !Number.isSafeInteger(input.sourceSequence) ||
    input.sourceSequence < 1 ||
    !input.sourceHash
  )
    return yield* new VectorIndexConflict({ message: "Invalid source identity." });
  let chunks: ReturnType<typeof projectAllowedChunks> = [];
  if (input.source.admission === "allowed") {
    const encoded = input.source.encodedMessage;
    const message: unknown = yield* decodeJsonMessage(encoded).pipe(
      Effect.mapError(() => new VectorIndexConflict({ message: "Invalid source message." })),
    );
    if (
      NodeCrypto.createHash("sha256").update(encoded).digest("hex") !== input.sourceHash ||
      typeof message !== "object" ||
      message === null ||
      !("id" in message) ||
      !("threadId" in message) ||
      !("text" in message) ||
      message.id !== input.messageId ||
      message.threadId !== input.threadId ||
      typeof message.text !== "string"
    ) {
      return yield* new VectorIndexConflict({
        message: "Source message does not match its projection.",
      });
    }
    chunks = projectAllowedChunks({ admission: "allowed", text: message.text });
  }
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO sh_vector_generations(generation,model_digest) VALUES (${input.generation},${input.modelDigest}) ON CONFLICT(generation) DO NOTHING`;
      const generations = yield* sql<{
        model_digest: string;
      }>`SELECT model_digest FROM sh_vector_generations WHERE generation=${input.generation}`;
      if (generations[0]?.model_digest !== input.modelDigest) {
        return yield* new VectorIndexConflict({ message: "Generation model digest mismatch." });
      }
      const source = yield* sql<{
        source_sequence: number;
        content_hash: string;
        deleted: number;
        thread_deleted: number;
        admission_state: string | null;
        admission_revision: number | null;
        admission_hash: string | null;
        admission_sequence: number | null;
        pending_create: number;
        admission_project: string | null;
        bound_project: string | null;
        archived_at: string | null;
      }>`
      SELECT m.source_sequence,m.content_hash,m.deleted,t.deleted AS thread_deleted,
        a.state AS admission_state,a.revision AS admission_revision,a.source_hash AS admission_hash,
        a.source_sequence AS admission_sequence,a.project_id AS admission_project,s.project_id AS bound_project,p.archived_at,
        EXISTS(SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND') AS pending_create
      FROM sh_message_projection m JOIN sh_native_projection t
        ON t.environment_id=m.environment_id AND t.thread_id=m.thread_id
      LEFT JOIN sh_source_admissions a ON a.environment_id=m.environment_id AND a.thread_id=m.thread_id AND a.message_id=m.message_id
      LEFT JOIN sh_thread_bindings b ON b.environment_id=m.environment_id AND b.t3_thread_id=m.thread_id AND b.binding_state='bound'
      LEFT JOIN sh_sessions s ON s.id=b.session_id LEFT JOIN sh_projects p ON p.id=s.project_id
      WHERE m.environment_id=${input.environmentId} AND m.thread_id=${input.threadId} AND m.message_id=${input.messageId}`;
      const current = source[0];
      if (
        !current ||
        current.source_sequence !== input.sourceSequence ||
        current.content_hash !== input.sourceHash ||
        (input.source.admission === "allowed" &&
          (current.deleted !== 0 ||
            current.thread_deleted !== 0 ||
            current.admission_state !== "allowed" ||
            current.admission_revision === null ||
            current.admission_hash !== current.content_hash ||
            current.admission_sequence !== current.source_sequence ||
            !current.bound_project ||
            current.admission_project !== current.bound_project ||
            current.pending_create !== 0 ||
            current.archived_at !== null))
      ) {
        return yield* new VectorIndexConflict({
          message: "Source projection is stale or deleted.",
        });
      }
      const existing =
        yield* sql<ChunkRow>`SELECT ordinal,source_sequence,admission_revision,record_id,content_hash,start_offset,end_offset,chunker_version,record_version,deleted
      FROM sh_vector_chunks WHERE generation=${input.generation} AND environment_id=${input.environmentId}
      AND thread_id=${input.threadId} AND message_id=${input.messageId}`;
      if (existing.some((row) => row.source_sequence > input.sourceSequence)) {
        return yield* new VectorIndexConflict({ message: "Source revision moved backwards." });
      }
      if (
        input.source.admission === "allowed" &&
        existing.some(
          (row) =>
            row.deleted === 1 &&
            row.ordinal < chunks.length &&
            row.admission_revision >= (current.admission_revision ?? 0),
        )
      ) {
        return yield* new VectorIndexConflict({
          message: "Tombstoned source requires a newer revision.",
        });
      }
      const old = new Map(existing.map((row) => [row.ordinal, row]));
      const count = existing.reduce((max, row) => Math.max(max, row.ordinal + 1), chunks.length);
      let jobs = 0;
      for (let ordinal = 0; ordinal < count; ordinal++) {
        const chunk = chunks[ordinal];
        const previous = old.get(ordinal);
        if (!chunk && !previous) continue;
        const id = previous?.record_id ?? recordId(input, ordinal);
        const deleted = chunk ? 0 : 1;
        const contentHash = chunk?.contentHash ?? previous!.content_hash;
        const start = chunk?.startOffset ?? previous!.start_offset;
        const end = chunk?.endOffset ?? previous!.end_offset;
        const changed =
          !previous ||
          previous.deleted !== deleted ||
          previous.content_hash !== contentHash ||
          previous.start_offset !== start ||
          previous.end_offset !== end ||
          previous.chunker_version !== CHUNKER_VERSION;
        const version = (previous?.record_version ?? 0) + (changed ? 1 : 0);
        yield* sql`INSERT INTO sh_vector_chunks(generation,environment_id,thread_id,message_id,ordinal,record_id,
        source_sequence,source_hash,chunker_version,start_offset,end_offset,content_hash,record_version,deleted,admission_revision)
        VALUES (${input.generation},${input.environmentId},${input.threadId},${input.messageId},${ordinal},${id},
        ${input.sourceSequence},${input.sourceHash},${CHUNKER_VERSION},${start},${end},${contentHash},${version},${deleted},${current.admission_revision ?? 0})
        ON CONFLICT(generation,environment_id,thread_id,message_id,ordinal) DO UPDATE SET
        source_sequence=excluded.source_sequence,source_hash=excluded.source_hash,chunker_version=excluded.chunker_version,
        start_offset=excluded.start_offset,end_offset=excluded.end_offset,content_hash=excluded.content_hash,
        record_version=excluded.record_version,deleted=excluded.deleted,admission_revision=excluded.admission_revision`;
        if (changed) {
          const operationId = NodeCrypto.randomUUID();
          yield* sql`INSERT INTO sh_vector_jobs(operation_id,generation,record_id,record_version,content_hash,kind)
          VALUES (${operationId},${input.generation},${id},${version},${contentHash},${deleted ? "DELETE" : "UPSERT"})
          ON CONFLICT(generation,record_id) DO UPDATE SET operation_id=excluded.operation_id,
          record_version=excluded.record_version,content_hash=excluded.content_hash,kind=excluded.kind,attempts=0,retry_at_ms=0`;
          jobs++;
        }
      }
      if (input.source.admission === "allowed") {
        yield* sql`INSERT INTO sh_vector_source_state(generation,environment_id,thread_id,message_id,source_sequence,source_hash,admission_revision)
          VALUES (${input.generation},${input.environmentId},${input.threadId},${input.messageId},${input.sourceSequence},${input.sourceHash},${current.admission_revision!})
          ON CONFLICT(generation,environment_id,thread_id,message_id) DO UPDATE SET source_sequence=excluded.source_sequence,
          source_hash=excluded.source_hash,admission_revision=excluded.admission_revision`;
      } else {
        yield* sql`DELETE FROM sh_vector_source_state WHERE generation=${input.generation} AND environment_id=${input.environmentId}
          AND thread_id=${input.threadId} AND message_id=${input.messageId}`;
      }
      return { jobs };
    }),
  );
});

export const acknowledge = Effect.fn("semanggi.vectorIndex.acknowledge")(function* (ack: {
  readonly operationId: string;
  readonly generation: string;
  readonly modelDigest: string;
  readonly recordId: string;
  readonly recordVersion: number;
  readonly contentHash: string;
  readonly kind: "UPSERT" | "DELETE";
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const jobs = yield* sql<{ operation_id: string }>`SELECT j.operation_id FROM sh_vector_jobs j
      JOIN sh_vector_generations g ON g.generation=j.generation
      JOIN sh_vector_chunks c ON c.generation=j.generation AND c.record_id=j.record_id
      JOIN sh_message_projection m ON m.environment_id=c.environment_id AND m.thread_id=c.thread_id AND m.message_id=c.message_id
      JOIN sh_native_projection t ON t.environment_id=c.environment_id AND t.thread_id=c.thread_id
      LEFT JOIN sh_source_admissions a ON a.environment_id=c.environment_id AND a.thread_id=c.thread_id AND a.message_id=c.message_id
      LEFT JOIN sh_thread_bindings b ON b.environment_id=c.environment_id AND b.t3_thread_id=c.thread_id AND b.binding_state='bound'
      LEFT JOIN sh_sessions s ON s.id=b.session_id LEFT JOIN sh_projects p ON p.id=s.project_id
      WHERE g.model_digest=${ack.modelDigest} AND j.operation_id=${ack.operationId} AND j.generation=${ack.generation} AND j.record_id=${ack.recordId}
      AND j.record_version=${ack.recordVersion} AND j.content_hash=${ack.contentHash} AND j.kind=${ack.kind}
      AND c.record_version=j.record_version AND c.content_hash=j.content_hash
      AND c.deleted=CASE j.kind WHEN 'DELETE' THEN 1 ELSE 0 END
      AND m.source_sequence=c.source_sequence AND m.content_hash=c.source_hash
      AND (j.kind='DELETE' OR (m.deleted=0 AND t.deleted=0 AND a.state='allowed' AND a.revision=c.admission_revision AND a.source_hash=m.content_hash AND a.source_sequence=m.source_sequence AND a.project_id=s.project_id AND p.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')))`;
      if (!jobs.length) return false;
      yield* sql`DELETE FROM sh_vector_jobs WHERE operation_id=${ack.operationId}`;
      return true;
    }),
  );
});

export const activateGeneration = Effect.fn("semanggi.vectorIndex.activateGeneration")(
  function* (input: {
    readonly environmentId: string;
    readonly generation: string;
    readonly modelDigest: string;
  }) {
    const sql = yield* SqlClient.SqlClient;
    if (
      !input.environmentId ||
      !input.generation ||
      !input.modelDigest ||
      input.modelDigest === "legacy-unverified"
    ) {
      return yield* new VectorIndexConflict({ message: "Invalid generation identity." });
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const ready = yield* sql<{
          cursor: number;
        }>`SELECT checkpoint.cursor FROM sh_ingestion_checkpoints checkpoint
      JOIN sh_vector_generations g ON g.generation=${input.generation} AND g.model_digest=${input.modelDigest}
      WHERE checkpoint.environment_id=${input.environmentId} AND checkpoint.state='LIVE' AND checkpoint.cursor>=checkpoint.high_water
      AND NOT EXISTS (SELECT 1 FROM sh_thread_refresh_queue q WHERE q.environment_id=checkpoint.environment_id)
      AND NOT EXISTS (SELECT 1 FROM sh_vector_jobs j JOIN sh_vector_chunks c ON c.generation=j.generation AND c.record_id=j.record_id
        WHERE c.environment_id=checkpoint.environment_id AND j.generation=g.generation)
      AND NOT EXISTS (
        SELECT 1 FROM sh_source_admissions a JOIN sh_message_projection m ON m.environment_id=a.environment_id AND m.thread_id=a.thread_id AND m.message_id=a.message_id
        JOIN sh_native_projection n ON n.environment_id=m.environment_id AND n.thread_id=m.thread_id
        JOIN sh_thread_bindings b ON b.environment_id=m.environment_id AND b.t3_thread_id=m.thread_id AND b.binding_state='bound'
        JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects p ON p.id=s.project_id
        WHERE a.environment_id=checkpoint.environment_id AND a.state='allowed' AND a.project_id=s.project_id AND p.archived_at IS NULL
        AND m.deleted=0 AND n.deleted=0 AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash
        AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')
        AND NOT EXISTS (SELECT 1 FROM sh_vector_source_state source_state WHERE source_state.generation=g.generation
          AND source_state.environment_id=a.environment_id AND source_state.thread_id=a.thread_id AND source_state.message_id=a.message_id
          AND source_state.source_sequence=a.source_sequence AND source_state.source_hash=a.source_hash AND source_state.admission_revision=a.revision)
      )`;
        if (!ready[0])
          return yield* new VectorIndexConflict({
            message: "Generation is not ready to activate.",
          });
        yield* sql`INSERT INTO sh_vector_active_generation(environment_id,generation,source_cursor)
      VALUES (${input.environmentId},${input.generation},${ready[0].cursor})
      ON CONFLICT(environment_id) DO UPDATE SET generation=excluded.generation,source_cursor=excluded.source_cursor`;
        return { cursor: ready[0].cursor };
      }),
    );
  },
);
