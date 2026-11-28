export interface RankedSource {
  readonly environmentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly sourceId: string;
}

export interface HybridHit<T extends RankedSource> {
  readonly source: T;
  readonly score: number;
  readonly lexicalRank: number | null;
  readonly semanticRank: number | null;
}

export function fuseRanks<T extends RankedSource>(input: {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly lexical: ReadonlyArray<T>;
  readonly semantic: ReadonlyArray<T>;
  readonly limit: number;
  readonly k?: number;
}): ReadonlyArray<HybridHit<T>> {
  const k = input.k ?? 60;
  if (
    !input.environmentId ||
    (input.projectId !== null && !input.projectId) ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    !Number.isFinite(k) ||
    k <= 0
  )
    throw new RangeError("Invalid ranking scope or limit");
  const result = new Map<
    string,
    {
      source: T;
      score: number;
      lexicalRank: number | null;
      semanticRank: number | null;
      insertion: number;
    }
  >();
  for (const [kind, candidates] of [
    ["lexical", input.lexical],
    ["semantic", input.semantic],
  ] as const) {
    const seen = new Set<string>();
    let scopedRank = 0;
    for (let index = 0; index < candidates.length; index++) {
      const source = candidates[index]!;
      if (
        source.environmentId !== input.environmentId ||
        (input.projectId !== null && source.projectId !== input.projectId)
      )
        continue;
      const key = JSON.stringify([source.environmentId, source.sessionId, source.sourceId]);
      if (seen.has(key)) continue;
      seen.add(key);
      const rank = ++scopedRank;
      const current = result.get(key);
      if (
        current &&
        (current.source.threadId !== source.threadId ||
          current.source.projectId !== source.projectId)
      )
        throw new Error("Conflicting source identity");
      const entry = current ?? {
        source,
        score: 0,
        lexicalRank: null,
        semanticRank: null,
        insertion: result.size,
      };
      entry.score += 1 / (k + rank);
      if (kind === "lexical") entry.lexicalRank = rank;
      else entry.semanticRank = rank;
      result.set(key, entry);
    }
  }
  return [...result.values()]
    .sort((a, b) => b.score - a.score || a.insertion - b.insertion)
    .slice(0, input.limit)
    .map(({ source, score, lexicalRank, semanticRank }) => ({
      source,
      score,
      lexicalRank,
      semanticRank,
    }));
}
