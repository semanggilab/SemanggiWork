import { describe, expect, it } from "@effect/vitest";
import { fuseRanks, type RankedSource } from "./HybridRanking.ts";

const hit = (sourceId: string, projectId = "p"): RankedSource => ({
  environmentId: "e",
  projectId,
  sessionId: sourceId,
  threadId: `t-${sourceId}`,
  sourceId,
});
describe("hybrid reciprocal rank fusion", () => {
  it("deduplicates each list, fuses shared sources, and scopes before ranking", () => {
    const a = hit("a");
    const b = hit("b");
    const result = fuseRanks({
      environmentId: "e",
      projectId: "p",
      lexical: [hit("outside", "other"), a, a, b],
      semantic: [b, a],
      limit: 10,
    });
    expect(result.map((entry) => entry.source.sourceId)).toEqual(["a", "b"]);
    expect(result[0]?.lexicalRank).toBe(1);
    expect(result[0]?.semanticRank).toBe(2);
    expect(result[1]?.lexicalRank).toBe(2);
    expect(result[1]?.semanticRank).toBe(1);
  });
  it("rejects conflicting identities and preserves lexical results when semantic is unavailable", () => {
    const a = hit("a");
    expect(() =>
      fuseRanks({
        environmentId: "e",
        projectId: "p",
        lexical: [a],
        semantic: [{ ...a, threadId: "different" }],
        limit: 2,
      }),
    ).toThrow();
    expect(
      fuseRanks({ environmentId: "e", projectId: "p", lexical: [a], semantic: [], limit: 2 })[0]
        ?.source,
    ).toEqual(a);
  });
});
