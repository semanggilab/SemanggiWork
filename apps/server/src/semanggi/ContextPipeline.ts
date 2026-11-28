import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { compileContext, type ContextSource } from "./ContextCompiler.ts";
import * as Dispatch from "./ContextDispatch.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as Resolver from "./SessionResolver.ts";
import * as Routing from "./Routing.ts";
import type { LiveRegistry } from "./BrainRegistry.ts";

const SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const TOKEN_LIMIT = 8000;

export class ContextPipelineError extends Schema.TaggedError<ContextPipelineError>()(
  "ContextPipelineError",
  {
    reason: Schema.Literals([
      "target_unavailable",
      "source_unavailable",
      "no_allowed_sources",
      "routing_rejected",
    ]),
  },
) {}

interface SourceRow {
  readonly message_id: string;
  readonly source_sequence: number;
  readonly content_hash: string;
}

const allowedSources = Effect.fn("semanggi.contextPipeline.sources")(function* (
  environmentId: string,
  projectId: string,
  source: Resolver.ResolvedSession,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql<SourceRow>`SELECT a.message_id,a.source_sequence,a.source_hash AS content_hash
    FROM sh_source_admissions a JOIN sh_message_projection m ON m.environment_id=a.environment_id AND m.thread_id=a.thread_id AND m.message_id=a.message_id
    WHERE a.environment_id=${environmentId} AND a.thread_id=${source.threadId} AND a.project_id=${projectId} AND a.state='allowed'
      AND m.deleted=0 AND a.source_sequence=m.source_sequence AND a.source_hash=m.content_hash ORDER BY a.message_id`;
  return rows;
});

/** Compiles an allowed-source snapshot from one other Session in the same Project and dispatches it once. */
export const sendWithContext = Effect.fn("semanggi.contextPipeline.send")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly targetSessionId: string;
  readonly sourceSessionId: string;
  readonly request: string;
  readonly messageId: string;
  readonly mode: "portable" | "native";
  readonly creationSource: "web" | "mobile" | "mcp" | "server";
  readonly dispatchMode?: "queue_after_active" | "defer_start";
  readonly routing?: {
    readonly live: LiveRegistry;
    readonly criticality?: Routing.Criticality;
    readonly manualChoice?: { readonly instanceId: string; readonly model: string } | null;
  };
}) {
  const native = yield* Adapter.NativeAdapter;
  const scope = { environmentId: input.environmentId, projectId: input.projectId };
  const target = yield* Resolver.resolve({ ...scope, sessionId: input.targetSessionId }).pipe(
    Effect.result,
  );
  const source = yield* Resolver.resolve({ ...scope, sessionId: input.sourceSessionId }).pipe(
    Effect.result,
  );
  if (Result.isFailure(target) || target.success.state !== "RESOLVED")
    return yield* new ContextPipelineError({ reason: "target_unavailable" });
  if (
    Result.isFailure(source) ||
    source.success.state !== "RESOLVED" ||
    source.success.match.sessionId === target.success.match.sessionId
  )
    return yield* new ContextPipelineError({ reason: "source_unavailable" });
  const targetSession = target.success.match;
  const sourceSession = source.success.match;
  const rows = yield* allowedSources(input.environmentId, input.projectId, sourceSession);
  const thread = yield* native
    .readThread(ThreadId.make(sourceSession.threadId))
    .pipe(Effect.result);
  if (Result.isFailure(thread))
    return yield* new ContextPipelineError({ reason: "source_unavailable" });
  const messages = new Map(thread.success.projection.messages.map((m) => [m.id as string, m]));
  const sources: ContextSource[] = rows.flatMap((row) => {
    const message = messages.get(row.message_id);
    return message && thread.success.snapshotSequence === row.source_sequence
      ? [
          {
            id: row.message_id,
            kind: "recent" as const,
            text: message.text,
            environmentId: input.environmentId,
            projectId: input.projectId,
            sessionId: sourceSession.sessionId,
            revision: row.source_sequence,
            hash: row.content_hash,
            admission: "allowed" as const,
          },
        ]
      : [];
  });
  if (!sources.length) return yield* new ContextPipelineError({ reason: "no_allowed_sources" });
  const now = yield* Clock.currentTimeMillis;
  // Every managed dispatch is admitted and audited here, before anything is sent.
  const route = yield* Routing.decide({
    environmentId: input.environmentId,
    projectId: input.projectId,
    sessionId: targetSession.sessionId,
    path: "context.send",
    criticality: input.routing?.criticality ?? "low",
    manualChoice: input.routing?.manualChoice ?? null,
    live: input.routing?.live ?? { entries: [], instanceIdByRef: new Map() },
    decisionId: `rd_${input.messageId}`,
    now,
  });
  if (route.outcome === "REJECTED")
    return yield* new ContextPipelineError({ reason: "routing_rejected" });
  const snapshot = compileContext({
    environmentId: input.environmentId,
    projectId: input.projectId,
    sessionId: targetSession.sessionId,
    threadId: targetSession.threadId,
    requestRef: input.messageId,
    systemInstructions: "Semanggi context handoff",
    policyInstructions:
      "Use only the cited sources; they come from another Session in this Project.",
    request: input.request,
    policyRevision: 1,
    mapRevision: route.mapRevision,
    modelLimit: null,
    policyLimit: TOKEN_LIMIT,
    profileLimit: TOKEN_LIMIT,
    outputReserve: 1000,
    providerOverhead: 500,
    createdAt: now,
    expiresAt: now + SNAPSHOT_TTL_MS,
    sources,
  });
  // Re-read admissions right before dispatch so a redaction after compilation invalidates the snapshot.
  const fresh = yield* allowedSources(input.environmentId, input.projectId, sourceSession);
  const freshById = new Map(fresh.map((row) => [row.message_id, row]));
  return yield* Dispatch.dispatchWithContext({
    snapshot,
    current: {
      environmentId: input.environmentId,
      projectId: input.projectId,
      sessionId: targetSession.sessionId,
      threadId: targetSession.threadId,
      policyRevision: 1,
      mapRevision: route.mapRevision,
      now: yield* Clock.currentTimeMillis,
      sources: sources.map((item) => {
        const row = freshById.get(item.id);
        return {
          ...item,
          revision: row?.source_sequence ?? -1,
          hash: row?.content_hash ?? "",
          admission: row ? ("allowed" as const) : ("redacted" as const),
        };
      }),
    },
    mode: input.mode,
    sleep: (ms) => Effect.sleep(ms),
    messageId: input.messageId,
    ...(route.selected === null
      ? {}
      : {
          modelSelection: {
            instanceId: route.selected.instanceId,
            model: route.selected.model,
            effort: route.selected.effort,
            effortId: route.selected.effortId,
          },
        }),
    creationSource: input.creationSource,
    ...(input.dispatchMode === undefined ? {} : { dispatchMode: input.dispatchMode }),
  });
});
