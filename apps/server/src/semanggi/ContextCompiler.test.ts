import { describe, expect, it } from "@effect/vitest";
import { compileContext, validateContextSnapshot, type ContextSource } from "./ContextCompiler.ts";

const source = (id: string, kind: ContextSource["kind"], text: string): ContextSource => ({
  id,
  kind,
  text,
  environmentId: "env",
  projectId: "project",
  sessionId: "source-session",
  revision: 1,
  hash: `hash-${id}`,
  admission: "allowed",
});
const input = () => ({
  environmentId: "env",
  projectId: "project",
  sessionId: "session",
  threadId: "thread",
  requestRef: "request-1",
  systemInstructions: "sys",
  policyInstructions: "rule",
  request: "task",
  policyRevision: 1,
  mapRevision: null,
  modelLimit: 12,
  policyLimit: 20,
  profileLimit: 20,
  outputReserve: 1,
  providerOverhead: 1,
  createdAt: 100,
  expiresAt: 200,
  sources: [
    source("retrieved", "retrieval", "retrieval text"),
    source("summary", "summary", "😀abcdefghijklmno"),
  ],
});
const current = (sources: ContextSource[]) => ({
  environmentId: "env",
  projectId: "project",
  sessionId: "session",
  threadId: "thread",
  policyRevision: 1,
  mapRevision: null,
  now: 150,
  sources,
});

describe("context snapshot compiler", () => {
  it("preserves required instructions, provenance, budget and Unicode truncation", () => {
    const args = input();
    const snapshot = compileContext(args);
    expect(snapshot.effectiveInputBudget).toBe(10);
    expect(snapshot.estimatedTokens).toBeLessThanOrEqual(snapshot.effectiveInputBudget);
    expect(snapshot.request).toBe("task");
    expect(snapshot.sources[0]?.id).toBe("summary");
    expect(snapshot.sources[0]?.excerpt).toBe("😀abcdefghijklmno");
    expect(snapshot.sources[1]?.truncated).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(validateContextSnapshot(snapshot, current(args.sources))).toBe(true);
  });

  it("rejects unpermitted and cross-project sources before applying the budget", () => {
    const args = input();
    expect(() =>
      compileContext({ ...args, sources: [{ ...args.sources[0]!, projectId: "other" }] }),
    ).toThrow();
    expect(() =>
      compileContext({ ...args, sources: [{ ...args.sources[0]!, admission: "redacted" }] }),
    ).toThrow();
    expect(() => compileContext({ ...args, modelLimit: 3 })).toThrow();
    expect(() =>
      compileContext({
        ...args,
        sources: [args.sources[0]!, { ...args.sources[0]!, hash: "different" }],
      }),
    ).toThrow();
  });

  it("invalidates snapshots after redaction, moves, revision changes, or expiry", () => {
    const args = input();
    const snapshot = compileContext(args);
    expect(
      validateContextSnapshot(
        snapshot,
        current(args.sources.map((s) => ({ ...s, admission: "redacted" }))),
      ),
    ).toBe(false);
    expect(
      validateContextSnapshot(
        snapshot,
        current(args.sources.map((s) => ({ ...s, projectId: "other" }))),
      ),
    ).toBe(false);
    expect(
      validateContextSnapshot(snapshot, current(args.sources.map((s) => ({ ...s, revision: 2 })))),
    ).toBe(false);
    expect(validateContextSnapshot(snapshot, { ...current(args.sources), now: 200 })).toBe(false);
    expect(validateContextSnapshot(snapshot, { ...current(args.sources), now: Number.NaN })).toBe(
      false,
    );
  });
});
