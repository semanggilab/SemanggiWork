// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import type { ServerProvider } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as BrainMap from "./BrainMap.ts";
import * as Registry from "./BrainRegistry.ts";
import * as Routing from "./Routing.ts";
import * as Storage from "./Storage.ts";

const provider = (
  instanceId: string,
  models: ReadonlyArray<{ slug: string; efforts: ReadonlyArray<string> }>,
  overrides: Partial<ServerProvider> = {},
) =>
  ({
    instanceId,
    driver: "codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      email: "person@example.com",
      profileId: "profile-secret",
      label: "Private Plan",
    },
    checkedAt: "2026-11-25T00:00:00.000Z",
    models: models.map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      capabilities: model.efforts.length
        ? {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Effort",
                type: "select",
                options: model.efforts.map((id) => ({ id, label: id })),
              },
            ],
          }
        : null,
    })),
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as unknown as ServerProvider;

const live = Registry.buildRegistry([
  provider("codex-main", [
    { slug: "small", efforts: ["low", "high"] },
    { slug: "plain", efforts: [] },
  ]),
  provider("claude-main", [{ slug: "big", efforts: ["high"] }], {
    usageLimits: {} as ServerProvider["usageLimits"],
  }),
  provider("broken", [{ slug: "gone", efforts: ["low"] }], { status: "error" }),
]);
const ref = (id: string) => Registry.instanceRefFor(id);
const brain = (
  instance: string,
  model: string,
  effort: string,
  cls: "low" | "medium" | "high",
): BrainMap.Brain => ({ instanceRef: ref(instance), model, effort, class: cls });
const issuesOf = (error: unknown) => (error as BrainMap.BrainMapError).issues;
const emptyMap = { low: [], medium: [], high: [] } as BrainMap.BrainMapContent;
const E = "env";

const applyMap = (content: BrainMap.BrainMapContent, id: string, now = 1000) =>
  Effect.gen(function* () {
    const draft = yield* BrainMap.createDraft({
      environmentId: E,
      kind: "map",
      content,
      actor: "tester",
      registry: live.entries,
      draftId: id,
      now,
    });
    return yield* BrainMap.applyDraft({
      environmentId: E,
      draftId: id,
      expectedHash: draft.contentHash,
      actor: "tester",
      registry: live.entries,
      now,
    });
  });

it.effect("registry keeps only configured model+effort and stores no credential data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const small = live.entries.find((e) => e.model === "small")!;
    assert.deepEqual(small.efforts, ["low", "high"]);
    assert.equal(small.quota, "unknown");
    assert.equal(live.entries.find((e) => e.model === "big")!.quota, "known");
    assert.equal(live.entries.find((e) => e.model === "gone")!.capability, "unavailable");
    yield* Registry.persistRegistry(E, live.entries, 5);
    const dump = JSON.stringify(yield* sql`SELECT * FROM sh_brain_registry`);
    for (const secret of ["person@example.com", "profile-secret", "Private Plan", "codex-main"])
      assert.notInclude(dump, secret);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("drafts enforce strict class match and configured model+effort", () =>
  Effect.gen(function* () {
    const bad = (content: BrainMap.BrainMapContent) =>
      BrainMap.createDraft({
        environmentId: E,
        kind: "map",
        content,
        actor: "t",
        registry: live.entries,
        draftId: "d",
        now: 1,
      }).pipe(Effect.flip);
    const wrongBucket = yield* bad({
      ...emptyMap,
      low: [brain("codex-main", "small", "low", "high")],
    });
    assert.deepEqual(issuesOf(wrongBucket), ["low[0]:class_mismatch"]);
    const unknown = yield* bad({
      ...emptyMap,
      low: [brain("codex-main", "invented", "low", "low")],
    });
    assert.deepEqual(issuesOf(unknown), ["low[0]:not_configured"]);
    const effort = yield* bad({ ...emptyMap, low: [brain("codex-main", "small", "max", "low")] });
    assert.deepEqual(issuesOf(effort), ["low[0]:effort_unsupported"]);
    const unavailable = yield* bad({ ...emptyMap, low: [brain("broken", "gone", "low", "low")] });
    assert.deepEqual(issuesOf(unavailable), ["low[0]:unavailable"]);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("approval is bound to hash, base revision and expiry; rollback is a new revision", () =>
  Effect.gen(function* () {
    const first = { ...emptyMap, low: [brain("codex-main", "small", "low", "low")] };
    const second = { ...emptyMap, low: [brain("codex-main", "small", "high", "low")] };
    assert.equal((yield* applyMap(first, "d1")).revision, 1);

    const stale = yield* BrainMap.createDraft({
      environmentId: E,
      kind: "map",
      content: second,
      actor: "t",
      registry: live.entries,
      draftId: "d2",
      now: 1000,
    });
    assert.deepEqual(stale.diff.map((d) => d.op).sort(), ["added", "removed"]);
    const apply = (draftId: string, expectedHash: string, now: number) =>
      BrainMap.applyDraft({
        environmentId: E,
        draftId,
        expectedHash,
        actor: "t",
        registry: live.entries,
        now,
      }).pipe(Effect.flip);
    assert.equal((yield* apply("d2", "wrong", 1001)).reason, "hash_mismatch");
    assert.equal((yield* apply("d2", stale.contentHash, stale.expiresAt)).reason, "expired");

    // A newer revision lands first, so the older draft conflicts instead of silently overwriting it.
    assert.equal((yield* applyMap({ ...emptyMap, medium: [] }, "d3", 1002)).revision, 2);
    assert.equal((yield* apply("d2", stale.contentHash, 1003)).reason, "conflict");

    const sql = yield* SqlClient.SqlClient;
    const rolled = yield* BrainMap.rollback({
      environmentId: E,
      kind: "map",
      toRevision: 1,
      expectedActive: 2,
      actor: "t",
      registry: live.entries,
      now: 1004,
    });
    assert.equal(rolled.revision, 3);
    const rows = yield* sql<{
      id: number;
      rollback_of: number | null;
    }>`SELECT id,rollback_of FROM sh_brain_revisions ORDER BY id`;
    assert.deepEqual(
      rows.map((r) => [r.id, r.rollback_of]),
      [
        [1, null],
        [2, null],
        [3, 1],
      ],
    );
    assert.equal((yield* BrainMap.getActive(E, "map"))?.revision, 3);
    const again = yield* BrainMap.rollback({
      environmentId: E,
      kind: "map",
      toRevision: 1,
      expectedActive: 2,
      actor: "t",
      registry: live.entries,
      now: 1005,
    }).pipe(Effect.flip);
    assert.equal(again.reason, "conflict");
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

const decide = (id: string, extra: Partial<Routing.DecideInput> = {}, registry = live) =>
  Routing.decide({
    environmentId: E,
    projectId: "p",
    sessionId: "s",
    path: "context.send",
    criticality: "low",
    live: registry,
    decisionId: id,
    now: 1,
    ...extra,
  });

it.effect("Manual never switches model; Auto picks by map order, class floor and policy", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const manual = yield* decide("m1", {
      manualChoice: { instanceId: "codex-main", model: "small" },
    });
    assert.deepEqual(
      [manual.outcome, manual.selected, manual.reason],
      ["MANUAL", null, "manual_choice_respected"],
    );
    const missing = yield* decide("m2", {
      manualChoice: { instanceId: "codex-main", model: "nope" },
    });
    assert.deepEqual([missing.outcome, missing.selected], ["REJECTED", null]);

    const noMap = yield* Routing.setSettings({
      environmentId: E,
      mode: "auto",
      allowUnknownQuota: true,
    }).pipe(Effect.flip);
    assert.equal(noMap.reason, "no_active_map");
    yield* applyMap(
      {
        low: [brain("codex-main", "small", "low", "low")],
        medium: [],
        high: [brain("claude-main", "big", "high", "high")],
      },
      "d2",
    );
    const incomplete = yield* Routing.setSettings({
      environmentId: E,
      mode: "auto",
      allowUnknownQuota: true,
      admittedPaths: [],
    }).pipe(Effect.flip);
    assert.equal(incomplete.reason, "coverage_incomplete");
    yield* Routing.setSettings({ environmentId: E, mode: "auto", allowUnknownQuota: true });

    const low = yield* decide("a1");
    assert.deepEqual(
      [low.outcome, low.selected?.model, low.selected?.effortId, low.mapRevision],
      ["SELECTED", "small", "reasoningEffort", 1],
    );
    const high = yield* decide("a2", { criticality: "high" });
    assert.equal(high.selected?.model, "big");
    const skipped = yield* decide("a3", { excluded: new Set([`${ref("codex-main")}|small`]) });
    assert.equal(skipped.selected?.model, "big");
    assert.equal(skipped.candidates[0]?.reason, "excluded_after_failure");

    yield* Routing.setSettings({ environmentId: E, mode: "auto", allowUnknownQuota: false });
    const strict = yield* decide("a4");
    // Only the known-quota Brain stays eligible once unknown quota is disallowed.
    assert.deepEqual([strict.outcome, strict.selected?.model], ["SELECTED", "big"]);
    assert.equal(strict.candidates[0]?.reason, "quota_unknown_not_allowed");

    const rows = yield* sql<{ n: number }>`SELECT count(*) AS n FROM sh_route_decisions`;
    assert.equal(rows[0]?.n, 6);
    // Replaying the same decision id does not add a row.
    yield* decide("a4");
    assert.equal(
      (yield* sql<{ n: number }>`SELECT count(*) AS n FROM sh_route_decisions`)[0]?.n,
      6,
    );
    const lowOnly = yield* decide(
      "a5",
      {},
      Registry.buildRegistry([provider("codex-main", [{ slug: "small", efforts: ["low"] }])]),
    );
    assert.deepEqual([lowOnly.outcome, lowOnly.reason], ["REJECTED", "NO_ELIGIBLE_RUNTIME"]);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect(
  "an invalid active map falls back to Bootstrap only when configured, never silently",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* applyMap({ ...emptyMap, low: [brain("codex-main", "small", "low", "low")] }, "d1");
      yield* Routing.setSettings({ environmentId: E, mode: "auto", allowUnknownQuota: true });
      const gone = Registry.buildRegistry([
        provider("claude-main", [{ slug: "big", efforts: ["high"] }]),
      ]);
      const none = yield* decide("r1", {}, gone);
      assert.deepEqual(
        [none.outcome, none.reason, none.bootstrapUsed],
        ["REJECTED", "NO_ELIGIBLE_RUNTIME", false],
      );

      const draft = yield* BrainMap.createDraft({
        environmentId: E,
        kind: "bootstrap",
        content: { low: null, medium: null, high: brain("claude-main", "big", "high", "high") },
        actor: "t",
        registry: gone.entries,
        draftId: "b1",
        now: 1,
      });
      yield* BrainMap.applyDraft({
        environmentId: E,
        draftId: "b1",
        expectedHash: draft.contentHash,
        actor: "t",
        registry: gone.entries,
        now: 2,
      });
      const boot = yield* decide("r2", {}, gone);
      assert.deepEqual(
        [boot.outcome, boot.bootstrapUsed, boot.selected?.model],
        ["SELECTED", true, "big"],
      );
      const stored = yield* sql<{
        bootstrap_used: number;
      }>`SELECT bootstrap_used FROM sh_route_decisions WHERE id='r2'`;
      assert.equal(stored[0]?.bootstrap_used, 1);
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it("retry and failover never redispatch work that may have taken effect", () => {
  const plan = (
    kind: Routing.FailureKind,
    extra: Partial<Parameters<typeof Routing.planFailure>[0]> = {},
  ) =>
    Routing.planFailure({
      kind,
      mode: "auto",
      retriesUsed: 0,
      failoversUsed: 0,
      dedupProven: true,
      jitter: () => 0,
      ...extra,
    }).action;
  assert.equal(plan("transient_before_acceptance"), "retry");
  assert.equal(plan("transient_before_acceptance", { dedupProven: false }), "reconcile");
  assert.equal(
    plan("transient_before_acceptance", { retriesUsed: Routing.MAX_RETRIES }),
    "reconcile",
  );
  assert.equal(plan("timeout_after_dispatch"), "reconcile");
  assert.equal(plan("tool_effect_possible"), "hold");
  assert.equal(plan("auth_invalid"), "show_setup");
  assert.equal(plan("quota_exhausted"), "failover");
  assert.equal(plan("quota_exhausted", { mode: "manual" }), "stop");
  assert.equal(plan("quota_exhausted", { failoversUsed: Routing.MAX_FAILOVERS }), "stop");
  assert.equal(plan("policy_denial"), "clarify");
});
