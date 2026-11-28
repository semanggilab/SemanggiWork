import { assert, it } from "@effect/vitest";
import corpus from "./Assess.corpus.json" with { type: "json" };
import heldout from "./Assess.heldout.json" with { type: "json" };
import * as Assess from "./Assess.ts";

it("rules assessment is offline, exact on typed commands, and asks when unsure", () => {
  const scored = corpus.items.map((item) => ({ item, got: Assess.assess(item.text) }));
  // Deterministic domain commands must never be sent to a model.
  for (const { item, got } of scored.filter(({ item }) => item.reasoningNeed === "none"))
    assert.equal(got.reasoningNeed, "none", item.text);
  // Rules must never under-rate high-risk work: a miss here would route risky work to a low class.
  for (const { item, got } of scored.filter(({ item }) => item.criticality === "high"))
    assert.equal(got.criticality, "high", item.text);
  const hits = scored.filter(({ item, got }) => item.reasoningNeed === got.reasoningNeed).length;
  assert.isAtLeast(hits / scored.length, 0.9);
  const unknown = Assess.assess("hmm bagaimana menurutmu soal itu");
  assert.isBelow(unknown.confidence, Assess.CLARIFY_BELOW);
});

it("on unseen prompts, rules never silently under-rate high-risk work", () => {
  for (const item of heldout.items) {
    const got = Assess.assess(item.text);
    // A miss is acceptable only when the rules say they are unsure, which makes the caller ask.
    if (item.criticality === "high" && got.criticality !== "high")
      assert.isBelow(got.confidence, Assess.CLARIFY_BELOW, item.text);
    if (item.reasoningNeed === "none") assert.equal(got.reasoningNeed, "none", item.text);
  }
});
