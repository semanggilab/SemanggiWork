import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Admission from "./SourceAdmission.ts";

export class AdmissionPolicyError extends Schema.TaggedError<AdmissionPolicyError>()(
  "AdmissionPolicyError",
  { reason: Schema.Literals(["session_unavailable", "invalid_request"]) },
) {}

/**
 * Policy: user and assistant messages of bound Sessions in non-archived Projects are allowed
 * unless a person revoked them. Revoked rows (redacted, excluded, secret) are never re-admitted here.
 */
export const syncAutomatic = Effect.fn("semanggi.admissionPolicy.sync")(function* (
  environmentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!environmentId.trim()) return yield* new AdmissionPolicyError({ reason: "invalid_request" });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO sh_source_admissions(environment_id,thread_id,message_id,project_id,source_sequence,source_hash,state,revision)
        SELECT m.environment_id,m.thread_id,m.message_id,s.project_id,m.source_sequence,m.content_hash,'allowed',1
        FROM sh_message_projection m
        JOIN sh_native_projection n ON n.environment_id=m.environment_id AND n.thread_id=m.thread_id
        JOIN sh_thread_bindings b ON b.environment_id=m.environment_id AND b.t3_thread_id=m.thread_id AND b.binding_state='bound'
        JOIN sh_sessions s ON s.id=b.session_id JOIN sh_projects p ON p.id=s.project_id
        WHERE m.environment_id=${environmentId} AND m.deleted=0 AND n.deleted=0
          AND m.role IN ('user','assistant') AND p.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state!='BOUND')
          AND NOT EXISTS (SELECT 1 FROM sh_source_admissions a WHERE a.environment_id=m.environment_id
            AND a.thread_id=m.thread_id AND a.message_id=m.message_id)`;
      // Follow edits and Project moves of messages that are still allowed.
      yield* sql`UPDATE sh_source_admissions SET
          project_id=(SELECT s.project_id FROM sh_thread_bindings b JOIN sh_sessions s ON s.id=b.session_id
            WHERE b.environment_id=sh_source_admissions.environment_id AND b.t3_thread_id=sh_source_admissions.thread_id AND b.binding_state='bound'),
          source_sequence=(SELECT m.source_sequence FROM sh_message_projection m WHERE m.environment_id=sh_source_admissions.environment_id
            AND m.thread_id=sh_source_admissions.thread_id AND m.message_id=sh_source_admissions.message_id),
          source_hash=(SELECT m.content_hash FROM sh_message_projection m WHERE m.environment_id=sh_source_admissions.environment_id
            AND m.thread_id=sh_source_admissions.thread_id AND m.message_id=sh_source_admissions.message_id),
          revision=revision+1
        WHERE environment_id=${environmentId} AND state='allowed' AND EXISTS (
          SELECT 1 FROM sh_message_projection m JOIN sh_thread_bindings b ON b.environment_id=m.environment_id
            AND b.t3_thread_id=m.thread_id AND b.binding_state='bound' JOIN sh_sessions s ON s.id=b.session_id
          WHERE m.environment_id=sh_source_admissions.environment_id AND m.thread_id=sh_source_admissions.thread_id
            AND m.message_id=sh_source_admissions.message_id AND m.deleted=0
            AND (m.source_sequence!=sh_source_admissions.source_sequence OR m.content_hash!=sh_source_admissions.source_hash
              OR s.project_id!=sh_source_admissions.project_id))`;
    }),
  );
});

/** Applies one state to every user/assistant message of a Session's thread; revoking also queues vector deletes. */
export const setThreadAdmission = Effect.fn("semanggi.admissionPolicy.setThread")(
  function* (input: {
    readonly environmentId: string;
    readonly sessionId: string;
    readonly state: "allowed" | "redacted" | "excluded" | "secret";
  }) {
    const sql = yield* SqlClient.SqlClient;
    if (!input.environmentId.trim() || !input.sessionId.trim())
      return yield* new AdmissionPolicyError({ reason: "invalid_request" });
    const sessions = yield* sql<{ thread_id: string; project_id: string }>`
    SELECT b.t3_thread_id AS thread_id,s.project_id FROM sh_sessions s
    JOIN sh_thread_bindings b ON b.session_id=s.id AND b.environment_id=${input.environmentId} AND b.binding_state='bound'
    JOIN sh_projects p ON p.id=s.project_id
    WHERE s.id=${input.sessionId} AND p.archived_at IS NULL`;
    const session = sessions[0];
    if (!session) return yield* new AdmissionPolicyError({ reason: "session_unavailable" });
    const messages = yield* sql<{ message_id: string; revision: number | null }>`
    SELECT m.message_id,a.revision FROM sh_message_projection m
    LEFT JOIN sh_source_admissions a ON a.environment_id=m.environment_id AND a.thread_id=m.thread_id AND a.message_id=m.message_id
    WHERE m.environment_id=${input.environmentId} AND m.thread_id=${session.thread_id} AND m.deleted=0
      AND m.role IN ('user','assistant') ORDER BY m.message_id`;
    let changed = 0;
    for (const message of messages) {
      yield* Admission.setAdmission({
        environmentId: input.environmentId,
        projectId: session.project_id,
        threadId: session.thread_id,
        messageId: message.message_id,
        expectedRevision: message.revision,
        state: input.state,
      });
      changed += 1;
    }
    return { changed };
  },
);
