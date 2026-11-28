import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class AdmissionConflict extends Schema.TaggedError<AdmissionConflict>()(
  "AdmissionConflict",
  {
    message: Schema.String,
  },
) {}

export const setAdmission = Effect.fn("semanggi.sourceAdmission.set")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly expectedRevision: number | null;
  readonly state: "allowed" | "redacted" | "excluded" | "secret";
}) {
  const sql = yield* SqlClient.SqlClient;
  if (
    [input.environmentId, input.projectId, input.threadId, input.messageId].some(
      (v) => !v.trim(),
    ) ||
    !["allowed", "redacted", "excluded", "secret"].includes(input.state) ||
    (input.expectedRevision !== null &&
      (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1))
  ) {
    return yield* new AdmissionConflict({ message: "Invalid source admission request." });
  }
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const sources = yield* sql<{
        source_sequence: number;
        content_hash: string;
        deleted: number;
        thread_deleted: number;
        archived_at: string | null;
      }>`
      SELECT m.source_sequence,m.content_hash,m.deleted,pr.deleted AS thread_deleted,p.archived_at
      FROM sh_message_projection m JOIN sh_native_projection pr ON pr.environment_id=m.environment_id AND pr.thread_id=m.thread_id
      JOIN sh_thread_bindings b ON b.environment_id=m.environment_id AND b.t3_thread_id=m.thread_id
      JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects p ON p.id=s.project_id
      WHERE m.environment_id=${input.environmentId} AND m.thread_id=${input.threadId} AND m.message_id=${input.messageId}
        AND s.project_id=${input.projectId} AND b.binding_state='bound'
        AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')`;
      const source = sources[0];
      if (
        !source ||
        (input.state === "allowed" &&
          (source.deleted !== 0 || source.thread_deleted !== 0 || source.archived_at !== null))
      ) {
        return yield* new AdmissionConflict({ message: "Source is unavailable in this scope." });
      }
      const existing = yield* sql<{ revision: number }>`SELECT revision FROM sh_source_admissions
      WHERE environment_id=${input.environmentId} AND thread_id=${input.threadId} AND message_id=${input.messageId}`;
      if ((existing[0]?.revision ?? null) !== input.expectedRevision) {
        return yield* new AdmissionConflict({ message: "Source admission revision conflict." });
      }
      const revision = (existing[0]?.revision ?? 0) + 1;
      yield* sql`INSERT INTO sh_source_admissions(environment_id,thread_id,message_id,project_id,source_sequence,source_hash,state,revision)
      VALUES (${input.environmentId},${input.threadId},${input.messageId},${input.projectId},${source.source_sequence},${source.content_hash},${input.state},${revision})
      ON CONFLICT(environment_id,thread_id,message_id) DO UPDATE SET project_id=excluded.project_id,
      source_sequence=excluded.source_sequence,source_hash=excluded.source_hash,state=excluded.state,revision=excluded.revision`;
      if (input.state !== "allowed") {
        yield* sql`DELETE FROM sh_vector_source_state WHERE environment_id=${input.environmentId} AND thread_id=${input.threadId} AND message_id=${input.messageId}`;
        yield* sql`UPDATE sh_vector_chunks SET deleted=1,record_version=record_version+CASE WHEN deleted=0 THEN 1 ELSE 0 END,
        admission_revision=${revision},source_sequence=${source.source_sequence},source_hash=${source.content_hash}
        WHERE environment_id=${input.environmentId} AND thread_id=${input.threadId} AND message_id=${input.messageId}`;
        yield* sql`INSERT INTO sh_vector_jobs(operation_id,generation,record_id,record_version,content_hash,kind)
        SELECT lower(hex(randomblob(16))),generation,record_id,record_version,content_hash,'DELETE' FROM sh_vector_chunks
        WHERE environment_id=${input.environmentId} AND thread_id=${input.threadId} AND message_id=${input.messageId}
        ON CONFLICT(generation,record_id) DO UPDATE SET operation_id=excluded.operation_id,
        record_version=excluded.record_version,content_hash=excluded.content_hash,kind=excluded.kind,attempts=0,retry_at_ms=0`;
      }
      return { revision };
    }),
  );
});
