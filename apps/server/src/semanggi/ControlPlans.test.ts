// @effect-diagnostics preferSchemaOverJson:off
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as BrainEvidence from "./BrainEvidence.ts";
import * as BrainMap from "./BrainMap.ts";
import * as Registry from "./BrainRegistry.ts";
import type { ControlOp } from "./Control.ts";
import * as Plans from "./ControlPlans.ts";
import * as Repository from "./Repository.ts";
import * as Storage from "./Storage.ts";
import type { ServerProvider } from "@t3tools/contracts";

const E = "env";
const A = "actor";
const registry = Registry.buildRegistry([
  {
    instanceId: "codex-main",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      {
        slug: "small",
        name: "small",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "E",
              type: "select",
              options: [{ id: "low", label: "low" }],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider,
]).entries;
const ref = Registry.instanceRefFor("codex-main");

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Repository.createProject({ id: "pa", name: "A" });
  yield* Repository.createSection({ id: "s1", projectId: "pa", parentId: null, name: "Riset" });
  yield* Repository.createSession({ id: "t1", projectId: "pa", sectionId: null, mode: "work" });
  return sql;
});
const move: ControlOp = { type: "session.move", sessionId: "t1", projectId: "pa", sectionId: "s1" };
const propose = (id: string, op: ControlOp, now = 1000) =>
  Plans.propose({ environmentId: E, actorId: A, planId: id, op, summary: "s", now });
const apply = (id: string, key: string, now = 1000, actor = A) =>
  Plans.apply({ environmentId: E, actorId: actor, planId: id, applyKey: key, registry, now });
const failure = <X, E>(effect: Effect.Effect<X, E, SqlClient.SqlClient>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((e) => (e as Plans.ControlPlanError).reason),
  );

it.effect("safe move applies atomically, returns the same receipt on retry and never re-runs", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const plan = yield* propose("p1", move);
    assert.equal(plan.requiresApproval, false);
    const first = yield* apply("p1", "k1");
    assert.equal(first.plan.state, "APPLIED");
    assert.equal(first.plan.receipt?.revision, 2);
    const again = yield* apply("p1", "k1");
    assert.equal(again.replay, true);
    assert.deepEqual(again.plan.receipt, first.plan.receipt);
    assert.equal(yield* failure(apply("p1", "other")), "invalid_state");
    const rows = yield* sql<{
      revision: number;
      section_id: string;
    }>`SELECT revision, section_id FROM sh_sessions WHERE id='t1'`;
    assert.deepEqual(rows[0], { revision: 2, section_id: "s1" });
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("a changed session revision makes the plan CONFLICTED and writes nothing", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    yield* propose("p1", move);
    yield* sql`UPDATE sh_sessions SET revision = revision + 1 WHERE id='t1'`;
    assert.equal(yield* failure(apply("p1", "k")), "conflict");
    assert.equal((yield* Plans.getPlan(E, "p1", 1000)).state, "CONFLICTED");
    const rows = yield* sql<{
      section_id: string | null;
    }>`SELECT section_id FROM sh_sessions WHERE id='t1'`;
    assert.equal(rows[0]!.section_id, null);
    assert.equal(yield* failure(apply("p1", "k2")), "invalid_state");
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("expired plans, other actors and read ops are refused", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* propose("p1", move);
    assert.equal(yield* failure(apply("p1", "k", 1000, "intruder")), "actor_mismatch");
    assert.equal(yield* failure(apply("p1", "k", 1000 + Plans.PLAN_TTL_MS)), "expired");
    assert.equal((yield* Plans.getPlan(E, "p1", 1000)).state, "EXPIRED");
    assert.equal(yield* failure(propose("p2", { type: "project.list" })), "read_only");
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

const content = (): BrainMap.BrainMapContent => ({
  low: [{ instanceRef: ref, model: "small", effort: "low", class: "low" }],
  medium: [],
  high: [],
});

it.effect(
  "Brain apply needs a bound approval; editing voids it; stale hash and replay are refused",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const draft = yield* BrainMap.createDraft({
        environmentId: E,
        kind: "map",
        content: content(),
        actor: A,
        registry,
        draftId: "d1",
        now: 1000,
      });
      const op: ControlOp = {
        type: "brain.apply",
        draftId: "d1",
        kind: "map",
        contentHash: draft.contentHash,
        evidenceIds: [],
      };
      const plan = yield* propose("p1", op);
      assert.equal(plan.requiresApproval, true);
      assert.equal(yield* failure(apply("p1", "k")), "approval_required");
      assert.equal(
        yield* failure(
          Plans.approve({
            environmentId: E,
            actorId: A,
            planId: "p1",
            expectedHash: "bad",
            expectedPlanRevision: 1,
            now: 1000,
          }),
        ),
        "hash_mismatch",
      );
      const approved = yield* Plans.approve({
        environmentId: E,
        actorId: A,
        planId: "p1",
        expectedHash: plan.opHash,
        expectedPlanRevision: 1,
        now: 1000,
      });
      assert.equal(approved.state, "APPROVED");
      // Editing creates plan revision 2; the old approval cannot be replayed against it.
      const edited = yield* Plans.edit({
        environmentId: E,
        actorId: A,
        planId: "p1",
        op: { ...op, evidenceIds: ["x"] },
        summary: "s2",
        now: 1000,
      });
      assert.equal(edited.state, "PROPOSED");
      assert.equal(edited.planRevision, 2);
      assert.equal(yield* failure(apply("p1", "k")), "approval_required");
      assert.equal(
        yield* failure(
          Plans.approve({
            environmentId: E,
            actorId: A,
            planId: "p1",
            expectedHash: plan.opHash,
            expectedPlanRevision: 1,
            now: 1000,
          }),
        ),
        "hash_mismatch",
      );
      yield* Plans.approve({
        environmentId: E,
        actorId: A,
        planId: "p1",
        expectedHash: edited.opHash,
        expectedPlanRevision: 2,
        now: 1000,
      });
      const done = yield* apply("p1", "k");
      assert.equal(done.plan.receipt?.operation, "brain.apply");
      assert.equal((yield* BrainMap.getActive(E, "map"))?.revision, done.plan.receipt?.revision);
      // The draft is already applied, so a second plan on it cannot be proposed.
      assert.equal(yield* failure(propose("p2", op)), "invalid");
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("approval expires and a changed active Brain revision conflicts at apply", () =>
  Effect.gen(function* () {
    yield* seed;
    const draft = yield* BrainMap.createDraft({
      environmentId: E,
      kind: "map",
      content: content(),
      actor: A,
      registry,
      draftId: "d1",
      now: 1000,
    });
    const op: ControlOp = {
      type: "brain.apply",
      draftId: "d1",
      kind: "map",
      contentHash: draft.contentHash,
      evidenceIds: [],
    };
    const plan = yield* propose("p1", op);
    assert.equal(
      yield* failure(
        Plans.approve({
          environmentId: E,
          actorId: A,
          planId: "p1",
          expectedHash: plan.opHash,
          expectedPlanRevision: 1,
          now: 1000 + Plans.PLAN_TTL_MS,
        }),
      ),
      "expired",
    );
    const other = yield* BrainMap.createDraft({
      environmentId: E,
      kind: "map",
      content: { ...content(), low: [] },
      actor: A,
      registry,
      draftId: "d2",
      now: 1000,
    });
    yield* BrainMap.applyDraft({
      environmentId: E,
      draftId: "d2",
      expectedHash: other.contentHash,
      actor: A,
      registry,
      now: 1000,
    });
    const plan2 = yield* propose("p3", op);
    yield* Plans.approve({
      environmentId: E,
      actorId: A,
      planId: "p3",
      expectedHash: plan2.opHash,
      expectedPlanRevision: 1,
      now: 1000,
    });
    assert.equal(yield* failure(apply("p3", "k")), "conflict");
    assert.equal((yield* BrainMap.getActive(E, "map"))?.revision, 1);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect(
  "evidence: external, stale and secret-bearing items never reach the draft; nothing auto-applies",
  () =>
    Effect.gen(function* () {
      const sql = yield* seed;
      const now = 10 * BrainEvidence.EVIDENCE_MAX_AGE_MS;
      const ev = (id: string, over: Partial<BrainEvidence.Evidence> = {}) =>
        BrainEvidence.submit({
          environmentId: E,
          actor: A,
          now,
          evidence: {
            id,
            sourceKind: "model_research",
            claim: "good at triage",
            sourceRef: "https://example.test/r",
            observedAt: now - 1000,
            class: "low",
            instanceRef: ref,
            model: "small",
            effort: "low",
            ...over,
          },
        });
      yield* ev("fresh");
      yield* ev("old", { observedAt: now - BrainEvidence.EVIDENCE_MAX_AGE_MS - 1 });
      yield* ev("ext", { model: "frontier-x" });
      const leaked = yield* ev("leak", { claim: "use api_key=abc" }).pipe(Effect.flip);
      assert.equal(leaked.reason, "secret_in_evidence");
      const built = yield* BrainEvidence.buildDraftFromEvidence({
        environmentId: E,
        actor: A,
        evidenceIds: ["fresh", "old", "ext"],
        registry,
        draftId: "d1",
        now,
      });
      assert.deepEqual(built.included, ["fresh"]);
      assert.deepEqual(built.excluded.map((e) => [e.id, e.reason]).sort(), [
        ["ext", "external_candidate"],
        ["old", "stale"],
      ]);
      assert.equal(yield* BrainMap.getActive(E, "map"), null);
      const nothing = yield* BrainEvidence.buildDraftFromEvidence({
        environmentId: E,
        actor: A,
        evidenceIds: ["old", "ext"],
        registry,
        draftId: "d2",
        now,
      }).pipe(Effect.flip);
      assert.equal(nothing.reason, "nothing_usable");
      const drafts = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_brain_drafts`;
      assert.equal(drafts[0]!.n, 1);
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
