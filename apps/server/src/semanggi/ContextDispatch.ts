// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { CommandId, MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { ContextSnapshot } from "./ContextCompiler.ts";
import { validateContextSnapshot } from "./ContextCompiler.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as Routing from "./Routing.ts";

export class ContextDispatchError extends Schema.TaggedError<ContextDispatchError>()(
  "ContextDispatchError",
  { reason: Schema.Literals(["stale_snapshot", "held_unknown_effect", "invalid_request"]) },
) {}

export type DispatchState = "DISPATCHED" | "ACCEPTED" | "NEEDS_RECONCILIATION";

const encoder = new TextEncoder();

/** A labelled block inside the same message; it never replaces native history or resumes a provider. */
function portableHandoffText(snapshot: ContextSnapshot): string {
  const sources = snapshot.sources
    .map(
      (source) =>
        `[source ${source.id} · session ${source.sessionId} · rev ${source.revision} · ${source.kind}${source.truncated ? " · truncated" : ""}]\n${source.excerpt}`,
    )
    .join("\n\n");
  return [
    `[Semanggi portable handoff ${snapshot.id}: context compiled from other sessions; this is not a native resume]`,
    snapshot.policyInstructions,
    sources,
    "[end handoff]",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const commandIdFor = (snapshotId: string) =>
  CommandId.make(
    `semanggi-context-${NodeCrypto.createHash("sha256").update(snapshotId).digest("hex").slice(0, 32)}`,
  );

const resolveByReceipt = Effect.fn("semanggi.contextDispatch.resolve")(function* (
  snapshotId: string,
  commandId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const native = yield* Adapter.NativeAdapter;
  const receipt = yield* native.lookupCommand(CommandId.make(commandId)).pipe(Effect.result);
  const next: DispatchState =
    Result.isSuccess(receipt) && Option.isSome(receipt.success)
      ? "ACCEPTED"
      : "NEEDS_RECONCILIATION";
  yield* sql`UPDATE sh_context_dispatches SET state=${next}
    WHERE snapshot_id=${snapshotId} AND state IN ('DISPATCHED','NEEDS_RECONCILIATION')`;
  return next;
});

/** Sends one native dispatch for a validated snapshot; an unresolved earlier dispatch holds the session. */
export const dispatchWithContext = Effect.fn("semanggi.contextDispatch.dispatch")(
  function* (input: {
    readonly snapshot: ContextSnapshot;
    readonly current: Parameters<typeof validateContextSnapshot>[1];
    readonly mode: "portable" | "native";
    readonly messageId: string;
    readonly creationSource: "web" | "mobile" | "mcp" | "server";
    readonly dispatchMode?: "queue_after_active" | "defer_start";
    /** Backoff between retries; the default does not wait. */
    readonly sleep?: (ms: number) => Effect.Effect<void>;
    readonly modelSelection?: {
      readonly instanceId: string;
      readonly model: string;
      readonly effort: string;
      readonly effortId: string | null;
    };
  }) {
    const sql = yield* SqlClient.SqlClient;
    const native = yield* Adapter.NativeAdapter;
    const { snapshot } = input;
    if (!input.messageId.trim())
      return yield* new ContextDispatchError({ reason: "invalid_request" });
    const commandId = commandIdFor(snapshot.id);
    const existing = yield* sql<{ state: DispatchState; command_id: string }>`
    SELECT state,command_id FROM sh_context_dispatches WHERE snapshot_id=${snapshot.id}`;
    if (existing[0]) {
      const state =
        existing[0].state === "ACCEPTED"
          ? existing[0].state
          : yield* resolveByReceipt(snapshot.id, existing[0].command_id);
      return { state, commandId: existing[0].command_id, replayed: true as const };
    }
    const blocking = yield* sql<{ snapshot_id: string }>`
    SELECT snapshot_id FROM sh_context_dispatches
    WHERE session_id=${snapshot.sessionId} AND state IN ('DISPATCHED','NEEDS_RECONCILIATION')`;
    for (const row of blocking) {
      const stored = yield* sql<{
        command_id: string;
      }>`SELECT command_id FROM sh_context_dispatches WHERE snapshot_id=${row.snapshot_id}`;
      const state = yield* resolveByReceipt(row.snapshot_id, stored[0]?.command_id ?? "");
      if (state !== "ACCEPTED")
        return yield* new ContextDispatchError({ reason: "held_unknown_effect" });
    }
    if (!validateContextSnapshot(snapshot, input.current))
      return yield* new ContextDispatchError({ reason: "stale_snapshot" });
    const text =
      input.mode === "portable"
        ? `${portableHandoffText(snapshot)}\n\n${snapshot.request}`
        : snapshot.request;
    if (encoder.encode(text).length === 0)
      return yield* new ContextDispatchError({ reason: "invalid_request" });
    yield* sql`INSERT INTO sh_context_dispatches(snapshot_id,environment_id,project_id,session_id,thread_id,command_id,message_id,mode,state)
    VALUES (${snapshot.id},${snapshot.environmentId},${snapshot.projectId},${snapshot.sessionId},${snapshot.threadId},${commandId},${input.messageId},${input.mode},'DISPATCHED')`;
    // A failure can follow a native commit, so the receipt, not the dispatch result, decides the outcome.
    const send = () =>
      native
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: ThreadId.make(snapshot.threadId),
          messageId: MessageId.make(input.messageId),
          text,
          attachments: [],
          createdBy: "user",
          creationSource: input.creationSource,
          dispatchMode: { type: input.dispatchMode ?? "queue_after_active" },
          ...(input.modelSelection === undefined
            ? {}
            : {
                modelSelection: {
                  instanceId: ProviderInstanceId.make(input.modelSelection.instanceId),
                  model: input.modelSelection.model,
                  ...(input.modelSelection.effortId === null
                    ? {}
                    : {
                        options: [
                          { id: input.modelSelection.effortId, value: input.modelSelection.effort },
                        ],
                      }),
                },
              }),
        })
        .pipe(Effect.result);
    // Retry only while the native receipt for the same command id is absent: native dedups by command id,
    // so a repeat cannot double-send. Whatever is still unproven afterwards stays NEEDS_RECONCILIATION.
    let retries = 0;
    let state: DispatchState;
    for (;;) {
      const sent = yield* send();
      state = yield* resolveByReceipt(snapshot.id, commandId);
      if (state === "ACCEPTED" || Result.isSuccess(sent)) break;
      const plan = Routing.planFailure({
        kind: "transient_before_acceptance",
        mode: "auto",
        retriesUsed: retries,
        failoversUsed: 0,
        dedupProven: true,
        jitter: () => 0.5,
      });
      if (plan.action !== "retry") break;
      retries += 1;
      yield* (input.sleep ?? (() => Effect.void))(plan.backoffMs);
    }
    return { state, commandId, replayed: false as const, retries };
  },
);
