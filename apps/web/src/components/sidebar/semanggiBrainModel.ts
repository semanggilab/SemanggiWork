import type {
  SemanggiBrain,
  SemanggiBrainClass,
  SemanggiBrainCommandResult,
  SemanggiBrainStateResult,
} from "@t3tools/contracts";

export const BRAIN_CLASSES: ReadonlyArray<SemanggiBrainClass> = ["low", "medium", "high"];
export type MapDraft = Record<SemanggiBrainClass, ReadonlyArray<SemanggiBrain>>;
export type RegistryEntry = SemanggiBrainStateResult["registry"][number];

export const emptyDraft = (): MapDraft => ({ low: [], medium: [], high: [] });

export const draftFromActive = (active: SemanggiBrainStateResult["map"]): MapDraft =>
  active
    ? { low: active.content.low, medium: active.content.medium, high: active.content.high }
    : emptyDraft();

const sameBrain = (a: SemanggiBrain, b: SemanggiBrain) =>
  a.instanceRef === b.instanceRef && a.model === b.model && a.effort === b.effort;

export const addBrain = (
  draft: MapDraft,
  cls: SemanggiBrainClass,
  brain: SemanggiBrain,
): MapDraft =>
  BRAIN_CLASSES.some((c) => draft[c].some((existing) => sameBrain(existing, brain)))
    ? draft
    : { ...draft, [cls]: [...draft[cls], { ...brain, class: cls }] };

export const removeBrain = (draft: MapDraft, cls: SemanggiBrainClass, index: number): MapDraft => ({
  ...draft,
  [cls]: draft[cls].filter((_, i) => i !== index),
});

export const moveUp = (draft: MapDraft, cls: SemanggiBrainClass, index: number): MapDraft => {
  if (index <= 0 || index >= draft[cls].length) return draft;
  const next = [...draft[cls]];
  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
  return { ...draft, [cls]: next };
};

/** Options a person can add: only configured models, one per supported effort. */
export const brainOptions = (registry: ReadonlyArray<RegistryEntry>) =>
  registry
    .filter((entry) => entry.capability === "configured")
    .flatMap((entry) =>
      (entry.efforts.length ? entry.efforts : ["default"]).map((effort) => ({
        key: `${entry.instanceRef}|${entry.model}|${effort}`,
        label: `${entry.model} · ${effort} (${entry.driver})`,
        brain: { instanceRef: entry.instanceRef, model: entry.model, effort },
      })),
    );

export const brainLabel = (registry: ReadonlyArray<RegistryEntry>, brain: SemanggiBrain) => {
  const entry = registry.find(
    (e) => e.instanceRef === brain.instanceRef && e.model === brain.model,
  );
  return `${brain.model} · ${brain.effort}${entry ? ` (${entry.driver})` : " (not configured)"}`;
};

export const describeDecision = (decision: SemanggiBrainStateResult["decisions"][number]) => {
  if (decision.outcome === "MANUAL") return "Manual · your model choice was kept";
  if (decision.outcome === "REJECTED")
    return decision.reason === "manual_choice_unavailable"
      ? "Manual · chosen model unavailable; nothing was switched"
      : "Auto · no eligible model; nothing was sent";
  return `Auto · ${decision.model} · ${decision.effort} (${decision.class})${
    decision.bootstrapUsed ? " · Bootstrap fallback" : ` · map r${decision.mapRevision}`
  }`;
};

export const DIFF_LABEL = { added: "Add", removed: "Remove", moved: "Move" } as const;
export type DiffEntry = NonNullable<SemanggiBrainCommandResult["draft"]>["diff"][number];

export const failureMessage = (reason: string | null) => {
  switch (reason) {
    case "conflict":
      return "Brain settings changed since this review. Review again.";
    case "expired":
      return "This review expired. Review again.";
    case "hash_mismatch":
      return "The reviewed content no longer matches. Review again.";
    case "invalid_brain":
      return "Some entries are not configured models with a supported effort.";
    case "coverage_incomplete":
      return "Auto stays off until every managed dispatch path is covered.";
    case "invalid_request":
      return "Auto needs an active Brain Map or Bootstrap first.";
    default:
      return "Could not save Brain settings.";
  }
};

const brainKey = (brain: SemanggiBrain) => `${brain.instanceRef}|${brain.model}|${brain.effort}`;

export const bootstrapKeys = (
  active: SemanggiBrainStateResult["bootstrap"],
): Record<SemanggiBrainClass, string> => ({
  low: active?.content.low ? brainKey(active.content.low) : "",
  medium: active?.content.medium ? brainKey(active.content.medium) : "",
  high: active?.content.high ? brainKey(active.content.high) : "",
});

export const bootstrapContent = (
  keys: Record<SemanggiBrainClass, string>,
  options: ReadonlyArray<{ readonly key: string; readonly brain: Omit<SemanggiBrain, "class"> }>,
) => {
  const pick = (cls: SemanggiBrainClass): SemanggiBrain | null => {
    const option = options.find((o) => o.key === keys[cls]);
    return option ? { ...option.brain, class: cls } : null;
  };
  return { low: pick("low"), medium: pick("medium"), high: pick("high") };
};
