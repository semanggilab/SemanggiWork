// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BrainMap from "./BrainMap.ts";
import type { Brain, BrainMapContent } from "./BrainMap.ts";
import type { BrainClass, RegistryEntry } from "./BrainRegistry.ts";
import { BRAIN_CLASSES, hasEffort } from "./BrainRegistry.ts";

/**
 * T3-SH-052: model evidence -> reviewable Brain draft.
 * Evidence never activates a model. Proposals include only evidence that is fresh and applies to a
 * configured registry entry; everything else is reported as excluded and stays a candidate label.
 */

export const EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export class EvidenceError extends Schema.TaggedError<EvidenceError>()("EvidenceError", {
  reason: Schema.Literals(["invalid", "secret_in_evidence", "not_found", "nothing_usable"]),
}) {}

const SECRET_LIKE =
  /(sk-[a-z0-9]{8,}|api[_-]?key|bearer\s+[a-z0-9._-]{12,}|password\s*[:=]|secret\s*[:=]|-----BEGIN)/iu;

export type EvidenceStatus =
  | "usable"
  | "stale"
  | "external_candidate"
  | "effort_unsupported"
  | "unavailable";

export interface Evidence {
  readonly id: string;
  readonly sourceKind: "model_research" | "benchmark" | "manual";
  readonly claim: string;
  readonly sourceRef: string;
  readonly observedAt: number;
  readonly class: BrainClass;
  readonly instanceRef: string;
  readonly model: string;
  readonly effort: string;
}

export const classify = (
  evidence: Pick<Evidence, "observedAt" | "instanceRef" | "model" | "effort">,
  registry: ReadonlyArray<RegistryEntry>,
  now: number,
): EvidenceStatus => {
  const entry = registry.find(
    (r) => r.instanceRef === evidence.instanceRef && r.model === evidence.model,
  );
  // A model that is not in the configured catalog is an external candidate and never becomes active here.
  if (!entry) return "external_candidate";
  if (entry.capability !== "configured" || entry.health === "error" || entry.health === "disabled")
    return "unavailable";
  if (!hasEffort(entry, evidence.effort)) return "effort_unsupported";
  if (now - evidence.observedAt > EVIDENCE_MAX_AGE_MS || evidence.observedAt > now + 60_000)
    return "stale";
  return "usable";
};

export const submit = Effect.fn("semanggi.brain.evidence.submit")(function* (input: {
  readonly environmentId: string;
  readonly actor: string;
  readonly evidence: Evidence;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const e = input.evidence;
  if (
    !e.id.trim() ||
    !e.claim.trim() ||
    e.claim.length > 2000 ||
    !e.sourceRef.trim() ||
    !BRAIN_CLASSES.includes(e.class) ||
    !e.instanceRef.trim() ||
    !e.model.trim() ||
    !e.effort.trim()
  )
    return yield* new EvidenceError({ reason: "invalid" });
  if (SECRET_LIKE.test(`${e.claim}\n${e.sourceRef}`))
    return yield* new EvidenceError({ reason: "secret_in_evidence" });
  yield* sql`INSERT INTO sh_brain_evidence(id,environment_id,source_kind,claim,source_ref,observed_at,class,instance_ref,model_slug,effort,created_by,created_at)
    VALUES (${e.id},${input.environmentId},${e.sourceKind},${e.claim},${e.sourceRef},${e.observedAt},${e.class},${e.instanceRef},${e.model},${e.effort},${input.actor},${input.now})`;
  return { id: e.id };
});

export const list = Effect.fn("semanggi.brain.evidence.list")(function* (
  environmentId: string,
  registry: ReadonlyArray<RegistryEntry>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    id: string;
    source_kind: Evidence["sourceKind"];
    claim: string;
    source_ref: string;
    observed_at: number;
    class: BrainClass;
    instance_ref: string;
    model_slug: string;
    effort: string;
  }>`SELECT id,source_kind,claim,source_ref,observed_at,class,instance_ref,model_slug,effort FROM sh_brain_evidence
    WHERE environment_id=${environmentId} ORDER BY created_at DESC, id LIMIT 100`;
  return rows.map((r) => {
    const evidence: Evidence = {
      id: r.id,
      sourceKind: r.source_kind,
      claim: r.claim,
      sourceRef: r.source_ref,
      observedAt: r.observed_at,
      class: r.class,
      instanceRef: r.instance_ref,
      model: r.model_slug,
      effort: r.effort,
    };
    return { ...evidence, status: classify(evidence, registry, now) };
  });
});

const brainKey = (b: Brain) => `${b.instanceRef}|${b.model}|${b.effort}`;

/**
 * Builds a Brain Map draft from the active map plus usable evidence, appended after existing entries.
 * The draft is stored but not applied; the caller wraps it in an approval-gated `brain.apply` plan.
 */
export const buildDraftFromEvidence = Effect.fn("semanggi.brain.evidence.buildDraft")(
  function* (input: {
    readonly environmentId: string;
    readonly actor: string;
    readonly evidenceIds: ReadonlyArray<string>;
    readonly registry: ReadonlyArray<RegistryEntry>;
    readonly draftId: string;
    readonly now: number;
  }) {
    const all = yield* list(input.environmentId, input.registry, input.now);
    const chosen = input.evidenceIds.map((id) => all.find((e) => e.id === id));
    if (chosen.some((e) => e === undefined))
      return yield* new EvidenceError({ reason: "not_found" });
    const picked = chosen as ReadonlyArray<(typeof all)[number]>;
    const active = yield* BrainMap.getActive(input.environmentId, "map");
    const base = (active?.content ?? { low: [], medium: [], high: [] }) as BrainMapContent;
    const next: Record<BrainClass, Brain[]> = {
      low: [...base.low],
      medium: [...base.medium],
      high: [...base.high],
    };
    const seen = new Set(BRAIN_CLASSES.flatMap((c) => next[c].map(brainKey)));
    const included: string[] = [];
    const excluded: Array<{ id: string; reason: EvidenceStatus | "duplicate" }> = [];
    for (const e of picked) {
      if (e.status !== "usable") {
        excluded.push({ id: e.id, reason: e.status });
        continue;
      }
      const brain: Brain = {
        instanceRef: e.instanceRef,
        model: e.model,
        effort: e.effort,
        class: e.class,
      };
      if (seen.has(brainKey(brain))) {
        excluded.push({ id: e.id, reason: "duplicate" });
        continue;
      }
      seen.add(brainKey(brain));
      next[e.class].push(brain);
      included.push(e.id);
    }
    if (included.length === 0) return yield* new EvidenceError({ reason: "nothing_usable" });
    const draft = yield* BrainMap.createDraft({
      environmentId: input.environmentId,
      kind: "map",
      content: next,
      actor: input.actor,
      registry: input.registry,
      draftId: input.draftId,
      now: input.now,
    });
    return {
      draft,
      included,
      excluded,
      limitations: [
        "Evidence is a claim by its source; it does not prove the account may use the model.",
        "External candidates and stale evidence are excluded and never become active automatically.",
      ],
    };
  },
);
