import { describe, expect, it } from "vite-plus/test";
import {
  addBrain,
  brainOptions,
  describeDecision,
  emptyDraft,
  failureMessage,
  moveUp,
  removeBrain,
  type RegistryEntry,
} from "./semanggiBrainModel";

const registry: RegistryEntry[] = [
  {
    instanceRef: "a",
    driver: "codex",
    model: "m1",
    efforts: ["low", "high"],
    health: "ready",
    capability: "configured",
    quota: "unknown",
  },
  {
    instanceRef: "b",
    driver: "claude",
    model: "m2",
    efforts: [],
    health: "ready",
    capability: "configured",
    quota: "unknown",
  },
  {
    instanceRef: "c",
    driver: "x",
    model: "m3",
    efforts: ["low"],
    health: "error",
    capability: "unavailable",
    quota: "unknown",
  },
];

describe("semanggiBrainModel", () => {
  it("offers only configured model+effort pairs and stamps the bucket class", () => {
    const options = brainOptions(registry);
    expect(options.map((o) => o.key)).toEqual(["a|m1|low", "a|m1|high", "b|m2|default"]);
    const draft = addBrain(emptyDraft(), "high", { ...options[1]!.brain, class: "low" });
    expect(draft.high[0]?.class).toBe("high");
    expect(addBrain(draft, "low", { ...options[1]!.brain, class: "low" })).toBe(draft);
  });

  it("reorders and removes entries", () => {
    const [first, second] = brainOptions(registry).map((o) => o.brain);
    let draft = addBrain(emptyDraft(), "low", { ...first!, class: "low" });
    draft = addBrain(draft, "low", { ...second!, class: "low" });
    expect(moveUp(draft, "low", 1).low.map((b) => b.effort)).toEqual(["high", "low"]);
    expect(removeBrain(draft, "low", 0).low.map((b) => b.effort)).toEqual(["high"]);
  });

  it("states honestly what a decision did", () => {
    const base = {
      id: "d",
      sessionId: "s",
      path: "context.send",
      mapRevision: 2,
      bootstrapUsed: false,
      model: null,
      effort: null,
      class: null,
      reason: "",
      createdAt: 1,
    } as const;
    expect(describeDecision({ ...base, mode: "manual", outcome: "MANUAL" })).toContain("kept");
    expect(
      describeDecision({
        ...base,
        mode: "auto",
        outcome: "REJECTED",
        reason: "NO_ELIGIBLE_RUNTIME",
      }),
    ).toContain("nothing was sent");
    expect(
      describeDecision({
        ...base,
        mode: "auto",
        outcome: "SELECTED",
        model: "m1",
        effort: "low",
        class: "low",
      }),
    ).toContain("map r2");
    expect(failureMessage("conflict")).toContain("Review again");
  });
});
