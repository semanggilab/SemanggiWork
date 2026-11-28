// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalJsonInEffect:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BrainMap from "./BrainMap.ts";
import {
  BRAIN_CLASSES,
  hasEffort,
  type BrainClass,
  type LiveRegistry,
  type RegistryEntry,
} from "./BrainRegistry.ts";

/** Dispatch paths that pass through `decide`; Auto is only enabled while this list is the complete managed set. */
export const MANAGED_DISPATCH_PATHS = ["context.send"] as const;
/** Paths that still use the native model choice and are labelled native/manual, not covered by the Brain Map. */
export const NATIVE_ONLY_PATHS = ["scheduled.task", "continuation", "native.composer"] as const;

export type RouteMode = "manual" | "auto";
export type Criticality = BrainClass;

export class RoutingError extends Schema.TaggedError<RoutingError>()("RoutingError", {
  reason: Schema.Literals(["no_active_map", "invalid_request", "coverage_incomplete"]),
}) {}

export interface RouteSettings {
  readonly mode: RouteMode;
  readonly allowUnknownQuota: boolean;
}

export const getSettings = Effect.fn("semanggi.routing.getSettings")(function* (
  environmentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    mode: RouteMode;
    allow_unknown_quota: number;
  }>`SELECT mode,allow_unknown_quota FROM sh_brain_settings WHERE environment_id=${environmentId}`;
  const row = rows[0];
  return {
    mode: row?.mode ?? "manual",
    allowUnknownQuota: row ? row.allow_unknown_quota === 1 : true,
  } satisfies RouteSettings;
});

/** Auto needs an active Map or Bootstrap, and every managed path must be wired to admission. */
export const setSettings = Effect.fn("semanggi.routing.setSettings")(function* (input: {
  readonly environmentId: string;
  readonly mode: RouteMode;
  readonly allowUnknownQuota: boolean;
  readonly admittedPaths?: ReadonlyArray<string>;
}) {
  const sql = yield* SqlClient.SqlClient;
  if (input.mode === "auto") {
    const admitted = new Set(input.admittedPaths ?? MANAGED_DISPATCH_PATHS);
    if (!MANAGED_DISPATCH_PATHS.every((path) => admitted.has(path)))
      return yield* new RoutingError({ reason: "coverage_incomplete" });
    const map = yield* BrainMap.getActive(input.environmentId, "map");
    const bootstrap = yield* BrainMap.getActive(input.environmentId, "bootstrap");
    if (!map && !bootstrap) return yield* new RoutingError({ reason: "no_active_map" });
  }
  yield* sql`INSERT INTO sh_brain_settings(environment_id,mode,allow_unknown_quota)
    VALUES (${input.environmentId},${input.mode},${input.allowUnknownQuota ? 1 : 0})
    ON CONFLICT(environment_id) DO UPDATE SET mode=excluded.mode,allow_unknown_quota=excluded.allow_unknown_quota`;
});

export interface Candidate {
  readonly instanceRef: string;
  readonly model: string;
  readonly effort: string;
  readonly class: BrainClass;
  readonly eligible: boolean;
  readonly reason: string;
}

export interface Selected {
  readonly instanceRef: string;
  readonly instanceId: string;
  readonly model: string;
  readonly effort: string;
  readonly effortId: string | null;
  readonly class: BrainClass;
}

export interface Decision {
  readonly decisionId: string;
  readonly mode: RouteMode;
  readonly outcome: "MANUAL" | "SELECTED" | "REJECTED";
  readonly mapRevision: number | null;
  readonly bootstrapUsed: boolean;
  readonly selected: Selected | null;
  readonly reason: string;
  readonly candidates: ReadonlyArray<Candidate>;
}

const classRank = (value: BrainClass) => BRAIN_CLASSES.indexOf(value);

const evaluate = (
  brain: BrainMap.Brain,
  registry: ReadonlyArray<RegistryEntry>,
  settings: RouteSettings,
  excluded: ReadonlySet<string>,
): Candidate => {
  const base = {
    instanceRef: brain.instanceRef,
    model: brain.model,
    effort: brain.effort,
    class: brain.class,
  };
  const entry = registry.find(
    (e) => e.instanceRef === brain.instanceRef && e.model === brain.model,
  );
  if (!entry) return { ...base, eligible: false, reason: "not_configured" };
  if (excluded.has(`${brain.instanceRef}|${brain.model}`))
    return { ...base, eligible: false, reason: "excluded_after_failure" };
  if (entry.capability !== "configured") return { ...base, eligible: false, reason: "unavailable" };
  if (entry.health === "error" || entry.health === "disabled")
    return { ...base, eligible: false, reason: `health_${entry.health}` };
  if (!hasEffort(entry, brain.effort))
    return { ...base, eligible: false, reason: "effort_unsupported" };
  if (entry.quota === "unknown" && !settings.allowUnknownQuota)
    return { ...base, eligible: false, reason: "quota_unknown_not_allowed" };
  return {
    ...base,
    eligible: true,
    reason: entry.quota === "unknown" ? "eligible_quota_unknown" : "eligible",
  };
};

export interface DecideInput {
  readonly environmentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly path: string;
  readonly criticality: Criticality;
  /** The model the person picked natively, if any. Manual mode never replaces it. */
  readonly manualChoice?: { readonly instanceId: string; readonly model: string } | null;
  readonly live: LiveRegistry;
  readonly excluded?: ReadonlySet<string>;
  readonly decisionId: string;
  readonly now: number;
}

/** Admission for one managed dispatch. Records the decision before anything is dispatched. */
export const decide = Effect.fn("semanggi.routing.decide")(function* (input: DecideInput) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* getSettings(input.environmentId);
  const registry = input.live.entries;
  const excluded = input.excluded ?? new Set<string>();
  const map = yield* BrainMap.getActive(input.environmentId, "map");
  const bootstrap = yield* BrainMap.getActive(input.environmentId, "bootstrap");
  let decision: Omit<Decision, "decisionId" | "mode">;

  if (settings.mode === "manual") {
    const choice = input.manualChoice;
    const found =
      choice === null || choice === undefined
        ? undefined
        : registry.find(
            (e) =>
              input.live.instanceIdByRef.get(e.instanceRef) === choice.instanceId &&
              e.model === choice.model &&
              e.capability === "configured",
          );
    decision =
      choice && !found
        ? {
            outcome: "REJECTED",
            mapRevision: null,
            bootstrapUsed: false,
            selected: null,
            reason: "manual_choice_unavailable",
            candidates: [],
          }
        : {
            outcome: "MANUAL",
            mapRevision: null,
            bootstrapUsed: false,
            selected: null,
            reason: choice ? "manual_choice_respected" : "manual_native_default",
            candidates: [],
          };
  } else {
    const mapIssues = map ? BrainMap.validate("map", map.content, registry) : null;
    const mapUsable = map !== null && mapIssues !== null && mapIssues.length === 0;
    const candidates: Candidate[] = [];
    let bootstrapUsed = false;
    let revision: number | null = map?.revision ?? null;
    const floor = classRank(input.criticality);
    let ordered: BrainMap.Brain[] = [];
    if (mapUsable) {
      const content = map.content as BrainMap.BrainMapContent;
      ordered = BRAIN_CLASSES.filter((c) => classRank(c) >= floor).flatMap((c) => content[c]);
    } else if (bootstrap) {
      const content = bootstrap.content as BrainMap.BootstrapContent;
      const bootIssues = BrainMap.validate("bootstrap", content, registry);
      if (bootIssues.length === 0) {
        bootstrapUsed = true;
        revision = bootstrap.revision;
        ordered = BRAIN_CLASSES.filter((c) => classRank(c) >= floor).flatMap((c) =>
          content[c] ? [content[c]] : [],
        );
      }
    }
    for (const brain of ordered) candidates.push(evaluate(brain, registry, settings, excluded));
    const pick = candidates.find((c) => c.eligible);
    const instanceId = pick ? input.live.instanceIdByRef.get(pick.instanceRef) : undefined;
    decision =
      pick && instanceId
        ? {
            outcome: "SELECTED",
            mapRevision: revision,
            bootstrapUsed,
            selected: {
              instanceRef: pick.instanceRef,
              instanceId,
              model: pick.model,
              effort: pick.effort,
              effortId:
                registry.find((e) => e.instanceRef === pick.instanceRef && e.model === pick.model)
                  ?.effortId ?? null,
              class: pick.class,
            },
            reason: bootstrapUsed ? "bootstrap_fallback" : "map_order",
            candidates,
          }
        : {
            outcome: "REJECTED",
            mapRevision: revision,
            bootstrapUsed,
            selected: null,
            reason: "NO_ELIGIBLE_RUNTIME",
            candidates,
          };
  }

  const chosen = decision.selected;
  yield* sql`INSERT INTO sh_route_decisions(id,environment_id,project_id,session_id,path,mode,outcome,map_revision,bootstrap_used,instance_ref,model_slug,effort,class,detail_json,created_at)
    VALUES (${input.decisionId},${input.environmentId},${input.projectId},${input.sessionId},${input.path},${settings.mode},${decision.outcome},${decision.mapRevision},${decision.bootstrapUsed ? 1 : 0},${chosen?.instanceRef ?? null},${chosen?.model ?? null},${chosen?.effort ?? null},${chosen?.class ?? null},${JSON.stringify({ reason: decision.reason, criticality: input.criticality, candidates: decision.candidates })},${input.now})
    ON CONFLICT(id) DO NOTHING`;
  return { decisionId: input.decisionId, mode: settings.mode, ...decision } satisfies Decision;
});

export const listDecisions = Effect.fn("semanggi.routing.listDecisions")(function* (
  environmentId: string,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    id: string;
    session_id: string;
    path: string;
    mode: RouteMode;
    outcome: Decision["outcome"];
    map_revision: number | null;
    bootstrap_used: number;
    model_slug: string | null;
    effort: string | null;
    class: BrainClass | null;
    detail_json: string;
    created_at: number;
  }>`SELECT id,session_id,path,mode,outcome,map_revision,bootstrap_used,model_slug,effort,class,detail_json,created_at
    FROM sh_route_decisions WHERE environment_id=${environmentId} ORDER BY created_at DESC,id DESC LIMIT ${limit}`;
});

export type FailureKind =
  | "auth_invalid"
  | "capability_invalid"
  | "quota_exhausted"
  | "transient_before_acceptance"
  | "timeout_after_dispatch"
  | "tool_effect_possible"
  | "policy_denial"
  | "ambiguous_target";

export type FailureAction =
  | { readonly action: "retry"; readonly backoffMs: number }
  | { readonly action: "failover"; readonly exclude: true }
  | { readonly action: "show_setup"; readonly exclude: true }
  | { readonly action: "reconcile" }
  | { readonly action: "hold" }
  | { readonly action: "clarify" }
  | { readonly action: "stop" };

export const MAX_RETRIES = 2;
export const MAX_FAILOVERS = 2;

/** Pure retry/failover policy. Anything that may already have taken effect is never dispatched again. */
export const planFailure = (input: {
  readonly kind: FailureKind;
  readonly mode: RouteMode;
  readonly retriesUsed: number;
  readonly failoversUsed: number;
  /** True only when native command dedup was proven for the same command id. */
  readonly dedupProven: boolean;
  /** Returns a fraction in [0,1); injected so tests are deterministic. */
  readonly jitter: () => number;
}): FailureAction => {
  const canFailover = input.mode === "auto" && input.failoversUsed < MAX_FAILOVERS;
  switch (input.kind) {
    case "auth_invalid":
    case "capability_invalid":
      return { action: "show_setup", exclude: true };
    case "quota_exhausted":
      return canFailover ? { action: "failover", exclude: true } : { action: "stop" };
    case "transient_before_acceptance":
      return input.dedupProven && input.retriesUsed < MAX_RETRIES
        ? {
            action: "retry",
            backoffMs: Math.round(500 * 2 ** input.retriesUsed * (1 + input.jitter() * 0.5)),
          }
        : { action: "reconcile" };
    case "timeout_after_dispatch":
      return { action: "reconcile" };
    case "tool_effect_possible":
      return { action: "hold" };
    case "policy_denial":
    case "ambiguous_target":
      return { action: "clarify" };
  }
};
