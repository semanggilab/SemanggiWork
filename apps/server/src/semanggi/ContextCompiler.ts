// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

export interface ContextSource {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly hash: string;
  readonly admission: "allowed" | "redacted" | "excluded" | "secret";
  readonly kind: "summary" | "recent" | "retrieval" | "artifact";
  readonly text: string;
}

export interface ContextSnapshot {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly requestRef: string;
  readonly policyRevision: number;
  readonly mapRevision: number | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly compilerVersion: "context-v1";
  readonly estimate: "utf8-bytes-divided-by-four";
  readonly effectiveInputBudget: number;
  readonly estimatedTokens: number;
  readonly systemInstructions: string;
  readonly policyInstructions: string;
  readonly request: string;
  readonly sources: ReadonlyArray<{
    readonly id: string;
    readonly sessionId: string;
    readonly revision: number;
    readonly hash: string;
    readonly kind: ContextSource["kind"];
    readonly excerpt: string;
    readonly truncated: boolean;
  }>;
  readonly droppedSources: ReadonlyArray<{
    readonly id: string;
    readonly sessionId: string;
    readonly reason: "budget";
  }>;
  readonly conservativeModelLimit: boolean;
}

const encoder = new TextEncoder();
const estimate = (text: string) => Math.ceil(encoder.encode(text).length / 4);
const order = { summary: 0, recent: 1, retrieval: 2, artifact: 3 } as const;

function truncate(text: string, byteLimit: number): string {
  let bytes = 0;
  let result = "";
  for (const point of text) {
    const size = encoder.encode(point).length;
    if (bytes + size > byteLimit) break;
    bytes += size;
    result += point;
  }
  return result;
}

export function compileContext(input: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly requestRef: string;
  readonly systemInstructions: string;
  readonly policyInstructions: string;
  readonly request: string;
  readonly policyRevision: number;
  readonly mapRevision: number | null;
  readonly modelLimit: number | null;
  readonly policyLimit: number;
  readonly profileLimit: number;
  readonly outputReserve: number;
  readonly providerOverhead: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly sources: ReadonlyArray<ContextSource>;
}): ContextSnapshot {
  const ids = [
    input.environmentId,
    input.projectId,
    input.sessionId,
    input.threadId,
    input.requestRef,
  ];
  const numbers = [
    input.policyRevision,
    input.policyLimit,
    input.profileLimit,
    input.outputReserve,
    input.providerOverhead,
    input.createdAt,
    input.expiresAt,
  ];
  if (
    ids.some((id) => !id.trim()) ||
    !input.request.trim() ||
    !input.systemInstructions.trim() ||
    !input.policyInstructions.trim() ||
    numbers.some((n) => !Number.isSafeInteger(n) || n < 0) ||
    input.policyRevision < 1 ||
    input.expiresAt <= input.createdAt ||
    (input.mapRevision !== null &&
      (!Number.isSafeInteger(input.mapRevision) || input.mapRevision < 1)) ||
    (input.modelLimit !== null && (!Number.isSafeInteger(input.modelLimit) || input.modelLimit < 1))
  ) {
    throw new Error("Invalid context request");
  }
  const seen = new Map<string, ContextSource>();
  for (const source of input.sources) {
    if (
      !source.id ||
      !source.sessionId ||
      source.environmentId !== input.environmentId ||
      source.projectId !== input.projectId ||
      source.admission !== "allowed" ||
      !Number.isSafeInteger(source.revision) ||
      source.revision < 1 ||
      !source.hash
    ) {
      throw new Error("Context source is not permitted in scope");
    }
    const key = JSON.stringify([source.sessionId, source.id]);
    const prior = seen.get(key);
    if (
      prior &&
      (prior.revision !== source.revision ||
        prior.hash !== source.hash ||
        prior.text !== source.text ||
        prior.kind !== source.kind)
    )
      throw new Error("Conflicting context provenance");
    seen.set(key, source);
  }
  const modelLimit = input.modelLimit ?? 4096;
  const budget =
    Math.min(16_000, modelLimit, input.policyLimit, input.profileLimit) -
    input.outputReserve -
    input.providerOverhead;
  const requestTokens =
    estimate(input.systemInstructions) +
    estimate(input.policyInstructions) +
    estimate(input.request);
  if (budget <= 0 || requestTokens > budget) throw new Error("Request exceeds context budget");
  let remaining = budget - requestTokens;
  let used = requestTokens;
  const selected: ContextSnapshot["sources"][number][] = [];
  const dropped: Array<{ id: string; sessionId: string; reason: "budget" }> = [];
  const sources = [...seen.values()].sort((a, b) => order[a.kind] - order[b.kind]);
  for (const source of sources) {
    if (remaining === 0) {
      dropped.push(
        Object.freeze({ id: source.id, sessionId: source.sessionId, reason: "budget" as const }),
      );
      continue;
    }
    const excerpt = truncate(source.text, remaining * 4);
    if (!excerpt) {
      dropped.push(
        Object.freeze({ id: source.id, sessionId: source.sessionId, reason: "budget" as const }),
      );
      continue;
    }
    const tokens = estimate(excerpt);
    remaining -= tokens;
    used += tokens;
    selected.push(
      Object.freeze({
        id: source.id,
        sessionId: source.sessionId,
        revision: source.revision,
        hash: source.hash,
        kind: source.kind,
        excerpt,
        truncated: excerpt !== source.text,
      }),
    );
  }
  return Object.freeze({
    id: NodeCrypto.randomUUID(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    threadId: input.threadId,
    requestRef: input.requestRef,
    policyRevision: input.policyRevision,
    mapRevision: input.mapRevision,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    compilerVersion: "context-v1",
    estimate: "utf8-bytes-divided-by-four",
    effectiveInputBudget: budget,
    estimatedTokens: used,
    systemInstructions: input.systemInstructions,
    policyInstructions: input.policyInstructions,
    request: input.request,
    sources: Object.freeze(selected),
    droppedSources: Object.freeze(dropped),
    conservativeModelLimit: input.modelLimit === null,
  });
}

export function validateContextSnapshot(
  snapshot: ContextSnapshot,
  current: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly sessionId: string;
    readonly threadId: string;
    readonly policyRevision: number;
    readonly mapRevision: number | null;
    readonly now: number;
    readonly sources: ReadonlyArray<
      Pick<
        ContextSource,
        "id" | "environmentId" | "projectId" | "sessionId" | "revision" | "hash" | "admission"
      >
    >;
  },
): boolean {
  if (
    !Number.isSafeInteger(current.now) ||
    current.now >= snapshot.expiresAt ||
    current.now < snapshot.createdAt ||
    current.environmentId !== snapshot.environmentId ||
    current.projectId !== snapshot.projectId ||
    current.sessionId !== snapshot.sessionId ||
    current.threadId !== snapshot.threadId ||
    current.policyRevision !== snapshot.policyRevision ||
    current.mapRevision !== snapshot.mapRevision
  )
    return false;
  const sources = new Map(
    current.sources.map((source) => [JSON.stringify([source.sessionId, source.id]), source]),
  );
  if (sources.size !== current.sources.length) return false;
  return snapshot.sources.every((source) => {
    const actual = sources.get(JSON.stringify([source.sessionId, source.id]));
    return (
      actual?.admission === "allowed" &&
      actual.environmentId === snapshot.environmentId &&
      actual.projectId === snapshot.projectId &&
      actual.revision === source.revision &&
      actual.hash === source.hash
    );
  });
}
