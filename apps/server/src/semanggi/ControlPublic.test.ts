import type { ServerProvider } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Registry from "./BrainRegistry.ts";
import * as ControlPublic from "./ControlPublic.ts";
import * as Repository from "./Repository.ts";
import * as Storage from "./Storage.ts";

const E = "env";
const provider = {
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
} as unknown as ServerProvider;
const run = (input: unknown) =>
  ControlPublic.runControl(E, "actor", [provider], { environmentId: E, ...(input as object) });

it.effect(
  "control RPC: exact move applies, ambiguity asks, unsupported refuses, evidence needs approval",
  () =>
    Effect.gen(function* () {
      yield* Repository.createProject({ id: "pa", name: "Project A" });
      yield* Repository.createSection({ id: "s1", projectId: "pa", parentId: null, name: "Riset" });
      yield* Repository.createSection({ id: "s2", projectId: "pa", parentId: null, name: "Draft" });
      yield* Repository.createSession({ id: "t1", projectId: "pa", sectionId: null, mode: "work" });
      const moved = yield* run({
        type: "interpret",
        utterance: "Pindahkan thread ini ke Section Draft",
        currentSessionId: "t1",
      });
      assert.equal(moved.kind, "applied");
      const listed = yield* run({
        type: "interpret",
        utterance: "Tampilkan sesi di section Draft di Project A",
      });
      assert.deepEqual(
        (listed.data as unknown as { rows: Array<{ id: string }> }).rows.map((r) => r.id),
        ["t1"],
      );
      yield* Repository.createSection({ id: "s3", projectId: "pa", parentId: "s2", name: "Riset" });
      const ambiguous = yield* run({
        type: "interpret",
        utterance: "Pindahkan thread ini ke Section Riset",
        currentSessionId: "t1",
      });
      assert.equal(ambiguous.kind, "ambiguous");
      const unsupported = yield* run({ type: "interpret", utterance: "show workflows" });
      assert.equal(unsupported.kind, "unsupported");
      const wrongEnv = yield* ControlPublic.runControl(E, "actor", [provider], {
        type: "plans",
        environmentId: "other",
      }).pipe(Effect.flip);
      assert.equal(wrongEnv.reason, "scope_mismatch");

      const ref = Registry.instanceRefFor("codex-main");
      yield* run({
        type: "evidence.submit",
        evidenceId: "e1",
        sourceKind: "manual",
        claim: "fine for triage",
        sourceRef: "note",
        observedAt: 0,
        class: "low",
        instanceRef: ref,
        model: "small",
        effort: "low",
      });
      const proposal = yield* run({
        type: "evidence.propose",
        planId: "p1",
        draftId: "d1",
        evidenceIds: ["e1"],
      });
      assert.equal(proposal.kind, "brain_proposal");
      const plan = (
        proposal.data as unknown as { plan: { opHash: string; requiresApproval: boolean } }
      ).plan;
      assert.equal(plan.requiresApproval, true);
      const early = yield* run({ type: "apply", planId: "p1", applyKey: "k" }).pipe(Effect.flip);
      assert.equal(early.reason, "approval_required");
      yield* run({
        type: "approve",
        planId: "p1",
        expectedHash: plan.opHash,
        expectedPlanRevision: 1,
      });
      const done = yield* run({ type: "apply", planId: "p1", applyKey: "k" });
      assert.equal(done.kind, "applied");
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
