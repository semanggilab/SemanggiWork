import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Lexical from "./LexicalSearch.ts";
import * as Semantic from "./SemanticSearch.ts";
import * as Worker from "./VectorWorker.ts";
import { fuseRanks, type RankedSource } from "./HybridRanking.ts";

export const search = Effect.fn("semanggi.hybridSearch.search")(function* (input: {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly query: string;
  readonly limit: number;
}) {
  const lexical = yield* Lexical.search(input);
  const worker = yield* Effect.serviceOption(Worker.VectorWorker);
  const semantic = Option.isSome(worker)
    ? yield* Semantic.search(input).pipe(
        Effect.provideService(Worker.VectorWorker, worker.value),
        Effect.result,
      )
    : null;
  type LexicalHit = (typeof lexical.matches)[number];
  type SemanticHit = Effect.Success<ReturnType<typeof Semantic.search>>["matches"][number];
  type Source = RankedSource &
    (
      | { readonly hit: LexicalHit; readonly origin: "lexical" }
      | { readonly hit: SemanticHit; readonly origin: "semantic" }
    );
  const lexicalSources: Source[] = lexical.matches.map((hit) => ({
    environmentId: input.environmentId,
    projectId: hit.projectId,
    sessionId: hit.sessionId,
    threadId: hit.threadId,
    sourceId: hit.messageId ? `message:${hit.messageId}` : "title",
    hit,
    origin: "lexical",
  }));
  const semanticSources: Source[] =
    semantic && Result.isSuccess(semantic)
      ? semantic.success.matches.map((hit) => ({
          environmentId: hit.environmentId,
          projectId: hit.projectId,
          sessionId: hit.sessionId,
          threadId: hit.threadId,
          sourceId: `message:${hit.sourceId}`,
          hit,
          origin: "semantic",
        }))
      : [];
  const matches = fuseRanks({
    environmentId: input.environmentId,
    projectId: input.projectId,
    lexical: lexicalSources,
    semantic: semanticSources,
    limit: input.limit,
  });
  return {
    matches: matches.map(({ source }) =>
      source.origin === "lexical"
        ? source.hit
        : {
            sessionId: source.hit.sessionId,
            threadId: source.hit.threadId,
            projectId: source.hit.projectId,
            mode: source.hit.mode,
            title: source.hit.title,
            source: "semantic" as const,
            messageId: source.hit.sourceId,
            freshness: "fresh" as const,
          },
    ),
    semanticState:
      semantic === null || Result.isFailure(semantic)
        ? ("unavailable" as const)
        : semantic.success.state,
    coverage: lexical.coverage,
    syncState: lexical.syncState,
  };
});
