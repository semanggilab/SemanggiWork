import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Search from "./LexicalSearch.ts";
import * as NativeAdapter from "./NativeAdapter.ts";

export class SessionResolutionError extends Schema.TaggedError<SessionResolutionError>()(
  "SessionResolutionError",
  { message: Schema.String },
) {}

export interface ResolvedSession {
  readonly sessionId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectId: string;
  readonly sectionId: string | null;
  readonly mode: "work" | "code";
}

type Resolution =
  | { readonly state: "RESOLVED"; readonly match: ResolvedSession }
  | { readonly state: "AMBIGUOUS" | "CANDIDATES"; readonly matches: ReadonlyArray<ResolvedSession> }
  | { readonly state: "NOT_FOUND" };

const confirm = Effect.fn("semanggi.sessionResolver.confirm")(function* (
  input: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly sectionId?: string | null;
  },
  candidate: ResolvedSession,
  expectedTitle: string | null,
) {
  const native = yield* NativeAdapter.NativeAdapter;
  const sql = yield* SqlClient.SqlClient;
  const snapshot = yield* native.readThread(ThreadId.make(candidate.threadId)).pipe(Effect.result);
  if (
    Result.isFailure(snapshot) ||
    snapshot.success.projection.thread.id !== candidate.threadId ||
    snapshot.success.projection.thread.deletedAt !== null ||
    (expectedTitle !== null && snapshot.success.projection.thread.title !== expectedTitle)
  )
    return false;
  const rows = yield* sql<{ session_id: string }>`SELECT s.id AS session_id FROM sh_sessions s
    JOIN sh_projects p ON p.id=s.project_id JOIN sh_thread_bindings b ON b.session_id=s.id
    JOIN sh_native_projection pr ON pr.environment_id=b.environment_id AND pr.thread_id=b.t3_thread_id
    WHERE s.id=${candidate.sessionId} AND b.environment_id=${input.environmentId}
    AND b.t3_thread_id=${candidate.threadId} AND s.project_id=${input.projectId}
    AND s.mode=${candidate.mode} AND s.section_id IS ${candidate.sectionId}
    AND b.binding_state='bound' AND p.archived_at IS NULL AND pr.deleted=0
    AND (${input.sectionId === undefined ? 0 : 1}=0 OR s.section_id IS ${input.sectionId ?? null})
    AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state != 'BOUND')`;
  return rows.length === 1;
});

export const resolve = Effect.fn("semanggi.sessionResolver.resolve")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly sectionId?: string | null;
  readonly sessionId?: string;
  readonly threadId?: string;
  readonly activeThreadId?: string;
  readonly query?: string;
}): Effect.fn.Return<
  Resolution,
  SessionResolutionError | Effect.Error<ReturnType<typeof Search.search>>,
  Effect.Services<ReturnType<typeof Search.search>>
> {
  const sql = yield* SqlClient.SqlClient;
  if (
    !input.environmentId.trim() ||
    !input.projectId.trim() ||
    [input.sessionId, input.threadId, input.activeThreadId].some(
      (value) => value !== undefined && !value.trim(),
    ) ||
    (input.sectionId !== undefined && input.sectionId !== null && !input.sectionId.trim())
  ) {
    return yield* new SessionResolutionError({ message: "Invalid resolution scope or identity." });
  }
  const rows = yield* sql<{
    session_id: string;
    thread_id: string;
    title: string;
    project_id: string;
    section_id: string | null;
    mode: "work" | "code";
  }>`SELECT s.id AS session_id,b.t3_thread_id AS thread_id,pr.title,s.project_id,s.section_id,s.mode
    FROM sh_sessions s JOIN sh_projects p ON p.id=s.project_id
    JOIN sh_thread_bindings b ON b.session_id=s.id
    JOIN sh_native_projection pr ON pr.environment_id=b.environment_id AND pr.thread_id=b.t3_thread_id
    WHERE b.environment_id=${input.environmentId} AND s.project_id=${input.projectId}
    AND b.binding_state='bound' AND p.archived_at IS NULL AND pr.deleted=0
    AND (${input.sectionId === undefined ? 0 : 1}=0 OR s.section_id IS ${input.sectionId ?? null})
    AND NOT EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id=s.id AND op.state != 'BOUND')
    ORDER BY s.id`;
  const matches: ResolvedSession[] = rows.map((row) => ({
    sessionId: row.session_id,
    threadId: row.thread_id,
    title: row.title,
    projectId: row.project_id,
    sectionId: row.section_id,
    mode: row.mode,
  }));
  const explicit =
    input.sessionId !== undefined
      ? matches.find((item) => item.sessionId === input.sessionId)
      : input.threadId !== undefined
        ? matches.find((item) => item.threadId === input.threadId)
        : undefined;
  if (input.sessionId !== undefined || input.threadId !== undefined) {
    if (
      !explicit ||
      (input.threadId !== undefined && explicit.threadId !== input.threadId) ||
      !(yield* confirm(input, explicit, null))
    ) {
      return yield* new SessionResolutionError({
        message: "Session is unavailable in this scope.",
      });
    }
    return { state: "RESOLVED", match: explicit };
  }
  if (input.activeThreadId !== undefined) {
    const active = matches.find((item) => item.threadId === input.activeThreadId);
    if (active && (yield* confirm(input, active, null)))
      return { state: "RESOLVED", match: active };
  }
  const query = input.query?.trim();
  if (!query) return { state: "NOT_FOUND" };
  const exactIds = matches.filter((item) => item.sessionId === query || item.threadId === query);
  const exact = exactIds.length ? exactIds : matches.filter((item) => item.title === query);
  const verified: ResolvedSession[] = [];
  for (const item of exact) {
    if (yield* confirm(input, item, exactIds.length ? null : query)) verified.push(item);
  }
  if (verified.length === 1) return { state: "RESOLVED", match: verified[0]! };
  if (verified.length > 1) return { state: "AMBIGUOUS", matches: verified };
  const candidates = yield* Search.search({
    environmentId: input.environmentId,
    projectId: input.projectId,
    query,
    limit: 50,
  });
  const eligible = new Map(matches.map((item) => [item.sessionId, item]));
  const filtered: ResolvedSession[] = [];
  for (const hit of candidates.matches) {
    const item = eligible.get(hit.sessionId);
    if (item && item.threadId === hit.threadId && (yield* confirm(input, item, null)))
      filtered.push(item);
  }
  return filtered.length ? { state: "CANDIDATES", matches: filtered } : { state: "NOT_FOUND" };
});
