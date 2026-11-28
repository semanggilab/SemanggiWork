import { assert, it } from "@effect/vitest";
import { resolveControlCommand, requiresApproval, type ControlSnapshot } from "./Control.ts";

const snapshot = (overrides: Partial<ControlSnapshot> = {}): ControlSnapshot => ({
  projects: [
    { id: "pa", name: "Project A" },
    { id: "pb", name: "Project B" },
  ],
  sections: [
    { id: "s1", projectId: "pa", parentId: null, name: "Riset" },
    { id: "s2", projectId: "pa", parentId: null, name: "Draft" },
    { id: "s3", projectId: "pb", parentId: null, name: "Riset" },
    { id: "s4", projectId: "pa", parentId: "s2", name: "Riset" },
  ],
  sessions: [{ id: "t1", projectId: "pa", sectionId: null }],
  currentSessionId: "t1",
  newId: () => "new-id",
  ...overrides,
});

it("exact lookups and moves resolve without a model (ID and EN)", () => {
  const s = snapshot();
  const list = resolveControlCommand("Tampilkan Section di Project A", s);
  assert.deepEqual(list.status === "exact" && list.op, { type: "section.list", projectId: "pa" });
  const en = resolveControlCommand("show all sections in project b.", s);
  assert.deepEqual(en.status === "exact" && en.op, { type: "section.list", projectId: "pb" });
  const move = resolveControlCommand("Pindahkan thread ini ke Section Draft", s);
  assert.deepEqual(move.status === "exact" && move.op, {
    type: "session.move",
    sessionId: "t1",
    projectId: "pa",
    sectionId: "s2",
  });
});

it("several targets named Riset require a choice and list only matching candidates", () => {
  const result = resolveControlCommand("Pindahkan thread ini ke Section Riset", snapshot());
  assert.equal(result.status, "ambiguous");
  if (result.status !== "ambiguous") return;
  assert.deepEqual(result.candidates.map((c) => c.id).sort(), ["s1", "s4"]);
  // Naming the project narrows to the pa sections only; still two, so still a choice.
  const scoped = resolveControlCommand(
    "move this thread to section Riset in project B",
    snapshot(),
  );
  assert.equal(
    scoped.status === "exact" && scoped.op.type === "session.move" && scoped.op.sectionId,
    "s3",
  );
});

it("unknown targets, broad destructive requests and unsupported domains never produce a mutation", () => {
  const s = snapshot();
  assert.equal(
    resolveControlCommand("Pindahkan thread ini ke Section Hantu", s).status,
    "not_found",
  );
  assert.deepEqual(resolveControlCommand("Hapus semua yang tidak penting", s), {
    status: "underspecified",
    reason: "too_broad",
  });
  assert.equal(resolveControlCommand("delete section Draft", s).status, "unsupported");
  for (const text of [
    "show tools",
    "tampilkan workflow",
    "list artifacts",
    "change policy to strict",
  ]) {
    const result = resolveControlCommand(text, s);
    assert.equal(result.status, "unsupported", text);
    assert.equal(result.status === "unsupported" && result.code, "CAPABILITY_UNAVAILABLE");
  }
  assert.equal(
    resolveControlCommand("tolong bantu saya dengan sesuatu", s).status,
    "underspecified",
  );
  assert.equal(
    resolveControlCommand(
      "Pindahkan thread ini ke Section Draft",
      snapshot({ currentSessionId: null }),
    ).status,
    "not_found",
  );
});

it("only Brain writes require approval by baseline policy", () => {
  assert.equal(
    requiresApproval({
      type: "brain.apply",
      draftId: "d",
      kind: "map",
      contentHash: "h",
      evidenceIds: [],
    }),
    true,
  );
  assert.equal(
    requiresApproval({ type: "session.move", sessionId: "t", projectId: "p", sectionId: null }),
    false,
  );
});
