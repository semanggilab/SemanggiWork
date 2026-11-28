// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalJsonInEffect:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import * as BrainMap from "./BrainMap.ts";
import type { RegistryEntry } from "./BrainRegistry.ts";
import { isReadOp, requiresApproval, type ControlOp } from "./Control.ts";
import * as Repository from "./Repository.ts";

/**
 * T3-SH-051: proposal, approval (actor/hash/expiry/revision), atomic apply and receipt.
 * State: PROPOSED -> APPROVED -> APPLIED, or REJECTED | EXPIRED | SUPERSEDED | CONFLICTED.
 * Credentials never appear in a plan; `brain.apply` references a stored draft by id and hash.
 */

export const PLAN_TTL_MS = 15 * 60 * 1000;

export type PlanState =
  | "PROPOSED"
  | "APPROVED"
  | "APPLIED"
  | "REJECTED"
  | "EXPIRED"
  | "SUPERSEDED"
  | "CONFLICTED";

export class ControlPlanError extends Schema.TaggedError<ControlPlanError>()("ControlPlanError", {
  reason: Schema.Literals([
    "not_found",
    "expired",
    "hash_mismatch",
    "revision_mismatch",
    "approval_required",
    "actor_mismatch",
    "conflict",
    "invalid_state",
    "read_only",
    "invalid",
    "capability_unavailable",
  ]),
  detail: Schema.optional(Schema.String),
}) {}

export interface Receipt {
  readonly planId: string;
  readonly operation: string;
  readonly target: string;
  readonly changes: ReadonlyArray<string>;
  readonly revision: number | null;
  readonly opHash: string;
  readonly appliedAt: number;
  readonly appliedBy: string;
}

export interface PlanView {
  readonly id: string;
  readonly state: PlanState;
  readonly planRevision: number;
  readonly opHash: string;
  readonly op: ControlOp;
  readonly summary: string;
  readonly requiresApproval: boolean;
  readonly expiresAt: number;
  readonly approvedBy: string | null;
  readonly receipt: Receipt | null;
}

interface PlanRow {
  readonly id: string;
  readonly environment_id: string;
  readonly actor_id: string;
  readonly op_json: string;
  readonly op_hash: string;
  readonly plan_revision: number;
  readonly state: PlanState;
  readonly requires_approval: number;
  readonly expected_json: string;
  readonly summary: string;
  readonly expires_at: number;
  readonly approved_by: string | null;
  readonly approved_hash: string | null;
  readonly approved_revision: number | null;
  readonly apply_key: string | null;
  readonly receipt_json: string | null;
}

const view = (row: PlanRow): PlanView => ({
  id: row.id,
  state: row.state,
  planRevision: row.plan_revision,
  opHash: row.op_hash,
  op: JSON.parse(row.op_json) as ControlOp,
  summary: row.summary,
  requiresApproval: row.requires_approval === 1,
  expiresAt: row.expires_at,
  approvedBy: row.approved_by,
  receipt: row.receipt_json ? (JSON.parse(row.receipt_json) as Receipt) : null,
});

const canonicalOp = (op: ControlOp) => JSON.stringify(op, Object.keys(op).sort());

/** The hash binds the operation to environment and actor so an approval cannot be replayed for another scope. */
export const hashOp = (environmentId: string, actorId: string, op: ControlOp) =>
  NodeCrypto.createHash("sha256")
    .update(`semanggi.plan\n${environmentId}\n${actorId}\n${canonicalOp(op)}`)
    .digest("hex");

/** Revisions of every record the operation reads or writes at the time of proposal. */
const captureExpected = Effect.fn("semanggi.control.captureExpected")(function* (
  environmentId: string,
  op: ControlOp,
) {
  const sql = yield* SqlClient.SqlClient;
  const expected: Record<string, number> = {};
  switch (op.type) {
    case "session.move": {
      const rows = yield* sql<{
        revision: number;
      }>`SELECT revision FROM sh_sessions WHERE id=${op.sessionId}`;
      if (!rows[0]) return yield* new ControlPlanError({ reason: "invalid", detail: "session" });
      expected[`session:${op.sessionId}`] = rows[0].revision;
      if (op.sectionId) {
        const sec = yield* sql<{
          revision: number;
          project_id: string;
        }>`SELECT revision, project_id FROM sh_sections WHERE id=${op.sectionId}`;
        if (!sec[0] || sec[0].project_id !== op.projectId)
          return yield* new ControlPlanError({ reason: "invalid", detail: "section" });
        expected[`section:${op.sectionId}`] = sec[0].revision;
      }
      break;
    }
    case "section.rename": {
      const rows = yield* sql<{
        revision: number;
      }>`SELECT revision FROM sh_sections WHERE id=${op.sectionId}`;
      if (!rows[0]) return yield* new ControlPlanError({ reason: "invalid", detail: "section" });
      expected[`section:${op.sectionId}`] = rows[0].revision;
      break;
    }
    case "section.create": {
      const rows = yield* sql<{
        revision: number;
      }>`SELECT revision FROM sh_projects WHERE id=${op.projectId}`;
      if (!rows[0]) return yield* new ControlPlanError({ reason: "invalid", detail: "project" });
      expected[`project:${op.projectId}`] = rows[0].revision;
      break;
    }
    case "brain.apply": {
      const draft = yield* sql<{
        base_revision: number;
        content_hash: string;
        applied_at: number | null;
      }>`
        SELECT base_revision, content_hash, applied_at FROM sh_brain_drafts WHERE id=${op.draftId} AND environment_id=${environmentId} AND kind=${op.kind}`;
      if (!draft[0] || draft[0].content_hash !== op.contentHash || draft[0].applied_at !== null)
        return yield* new ControlPlanError({ reason: "invalid", detail: "draft" });
      expected[`brain:${op.kind}`] = draft[0].base_revision;
      break;
    }
    default:
      break;
  }
  return expected;
});

const loadRow = Effect.fn("semanggi.control.load")(function* (
  environmentId: string,
  planId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql<PlanRow>`SELECT * FROM sh_control_plans WHERE id=${planId} AND environment_id=${environmentId}`;
  if (!rows[0]) return yield* new ControlPlanError({ reason: "not_found" });
  return rows[0];
});

/** Marks a lapsed plan EXPIRED. Returns the refreshed row. */
const expireIfLapsed = Effect.fn("semanggi.control.expire")(function* (row: PlanRow, now: number) {
  const sql = yield* SqlClient.SqlClient;
  if ((row.state === "PROPOSED" || row.state === "APPROVED") && row.expires_at <= now) {
    yield* sql`UPDATE sh_control_plans SET state='EXPIRED', updated_at=${now} WHERE id=${row.id}`;
    return { ...row, state: "EXPIRED" as const };
  }
  return row;
});

export const propose = Effect.fn("semanggi.control.propose")(function* (input: {
  readonly environmentId: string;
  readonly actorId: string;
  readonly planId: string;
  readonly op: ControlOp;
  readonly summary: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  if (isReadOp(input.op)) return yield* new ControlPlanError({ reason: "read_only" });
  const expected = yield* captureExpected(input.environmentId, input.op);
  const hash = hashOp(input.environmentId, input.actorId, input.op);
  yield* sql`INSERT INTO sh_control_plans(id,environment_id,actor_id,op_json,op_hash,state,requires_approval,expected_json,summary,expires_at,created_at,updated_at)
    VALUES (${input.planId},${input.environmentId},${input.actorId},${canonicalOp(input.op)},${hash},'PROPOSED',${requiresApproval(input.op) ? 1 : 0},${JSON.stringify(expected)},${input.summary},${input.now + PLAN_TTL_MS},${input.now},${input.now})`;
  return view(yield* loadRow(input.environmentId, input.planId));
});

/** Editing creates a new plan revision; any earlier approval is void because its hash and revision no longer match. */
export const edit = Effect.fn("semanggi.control.edit")(function* (input: {
  readonly environmentId: string;
  readonly actorId: string;
  readonly planId: string;
  readonly op: ControlOp;
  readonly summary: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* loadRow(input.environmentId, input.planId).pipe(
    Effect.flatMap((r) => expireIfLapsed(r, input.now)),
  );
  if (row.actor_id !== input.actorId)
    return yield* new ControlPlanError({ reason: "actor_mismatch" });
  if (row.state === "EXPIRED") return yield* new ControlPlanError({ reason: "expired" });
  if (row.state !== "PROPOSED" && row.state !== "APPROVED")
    return yield* new ControlPlanError({ reason: "invalid_state" });
  if (isReadOp(input.op)) return yield* new ControlPlanError({ reason: "read_only" });
  const expected = yield* captureExpected(input.environmentId, input.op);
  const hash = hashOp(input.environmentId, input.actorId, input.op);
  yield* sql`UPDATE sh_control_plans SET op_json=${canonicalOp(input.op)}, op_hash=${hash}, plan_revision=plan_revision+1,
    state='PROPOSED', requires_approval=${requiresApproval(input.op) ? 1 : 0}, expected_json=${JSON.stringify(expected)},
    summary=${input.summary}, expires_at=${input.now + PLAN_TTL_MS},
    approved_by=NULL, approved_hash=NULL, approved_revision=NULL, approved_at=NULL, updated_at=${input.now}
    WHERE id=${input.planId}`;
  return view(yield* loadRow(input.environmentId, input.planId));
});

export const approve = Effect.fn("semanggi.control.approve")(function* (input: {
  readonly environmentId: string;
  readonly actorId: string;
  readonly planId: string;
  readonly expectedHash: string;
  readonly expectedPlanRevision: number;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* loadRow(input.environmentId, input.planId).pipe(
    Effect.flatMap((r) => expireIfLapsed(r, input.now)),
  );
  if (row.state === "EXPIRED") return yield* new ControlPlanError({ reason: "expired" });
  if (row.state !== "PROPOSED") return yield* new ControlPlanError({ reason: "invalid_state" });
  if (row.actor_id !== input.actorId)
    return yield* new ControlPlanError({ reason: "actor_mismatch" });
  if (row.op_hash !== input.expectedHash)
    return yield* new ControlPlanError({ reason: "hash_mismatch" });
  if (row.plan_revision !== input.expectedPlanRevision)
    return yield* new ControlPlanError({ reason: "revision_mismatch" });
  yield* sql`UPDATE sh_control_plans SET state='APPROVED', approved_by=${input.actorId}, approved_hash=${row.op_hash},
    approved_revision=${row.plan_revision}, approved_at=${input.now}, updated_at=${input.now} WHERE id=${input.planId}`;
  return view(yield* loadRow(input.environmentId, input.planId));
});

export const reject = Effect.fn("semanggi.control.reject")(function* (input: {
  readonly environmentId: string;
  readonly actorId: string;
  readonly planId: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* loadRow(input.environmentId, input.planId);
  if (row.actor_id !== input.actorId)
    return yield* new ControlPlanError({ reason: "actor_mismatch" });
  if (row.state !== "PROPOSED" && row.state !== "APPROVED")
    return yield* new ControlPlanError({ reason: "invalid_state" });
  yield* sql`UPDATE sh_control_plans SET state='REJECTED', updated_at=${input.now} WHERE id=${input.planId}`;
  return view(yield* loadRow(input.environmentId, input.planId));
});

export const getPlan = Effect.fn("semanggi.control.get")(function* (
  environmentId: string,
  planId: string,
  now: number,
) {
  const row = yield* loadRow(environmentId, planId).pipe(
    Effect.flatMap((r) => expireIfLapsed(r, now)),
  );
  return view(row);
});

export const listPlans = Effect.fn("semanggi.control.list")(function* (
  environmentId: string,
  actorId: string,
  now: number,
  limit = 20,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE sh_control_plans SET state='EXPIRED', updated_at=${now}
    WHERE environment_id=${environmentId} AND state IN ('PROPOSED','APPROVED') AND expires_at <= ${now}`;
  const rows =
    yield* sql<PlanRow>`SELECT * FROM sh_control_plans WHERE environment_id=${environmentId} AND actor_id=${actorId}
    ORDER BY created_at DESC, id LIMIT ${limit}`;
  return rows.map(view);
});

/**
 * Apply is atomic across the domain write, the audit row, and the plan state. A same-key retry returns
 * the stored receipt without running the change again; a different key on an applied plan is refused.
 * Stale revisions mark the plan CONFLICTED (committed) and write nothing else.
 */
export const apply = Effect.fn("semanggi.control.apply")(function* (input: {
  readonly environmentId: string;
  readonly actorId: string;
  readonly planId: string;
  readonly applyKey: string;
  readonly registry: ReadonlyArray<RegistryEntry>;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const outcome = yield* sql.withTransaction(
    Effect.gen(function* () {
      const loaded = yield* loadRow(input.environmentId, input.planId);
      if (loaded.state === "APPLIED") {
        if (loaded.apply_key === input.applyKey && loaded.actor_id === input.actorId)
          return { ok: true as const, plan: view(loaded), replay: true };
        return {
          ok: false as const,
          error: new ControlPlanError({ reason: "invalid_state", detail: "already_applied" }),
        };
      }
      const row = yield* expireIfLapsed(loaded, input.now);
      if (row.state === "EXPIRED")
        return { ok: false as const, error: new ControlPlanError({ reason: "expired" }) };
      if (row.actor_id !== input.actorId)
        return { ok: false as const, error: new ControlPlanError({ reason: "actor_mismatch" }) };
      if (row.requires_approval === 1) {
        if (row.state !== "APPROVED")
          return {
            ok: false as const,
            error: new ControlPlanError({ reason: "approval_required" }),
          };
        if (
          row.approved_by !== input.actorId ||
          row.approved_hash !== row.op_hash ||
          row.approved_revision !== row.plan_revision
        )
          return { ok: false as const, error: new ControlPlanError({ reason: "hash_mismatch" }) };
      } else if (row.state !== "PROPOSED" && row.state !== "APPROVED") {
        return { ok: false as const, error: new ControlPlanError({ reason: "invalid_state" }) };
      }
      const op = JSON.parse(row.op_json) as ControlOp;
      if (hashOp(input.environmentId, row.actor_id, op) !== row.op_hash)
        return { ok: false as const, error: new ControlPlanError({ reason: "hash_mismatch" }) };
      // Re-check every captured revision against the live data before writing.
      const current = yield* captureExpected(input.environmentId, op).pipe(
        Effect.catchTags({ ControlPlanError: () => Effect.succeed(null) }),
      );
      const expected = JSON.parse(row.expected_json) as Record<string, number>;
      const same =
        current !== null &&
        Object.keys(expected).length === Object.keys(current).length &&
        Object.entries(expected).every(([k, v]) => current[k] === v);
      if (!same) {
        yield* sql`UPDATE sh_control_plans SET state='CONFLICTED', updated_at=${input.now} WHERE id=${row.id}`;
        return { ok: false as const, error: new ControlPlanError({ reason: "conflict" }) };
      }
      const result = yield* execute(input, op, expected);
      const receipt: Receipt = {
        planId: row.id,
        operation: op.type,
        target: result.target,
        changes: result.changes,
        revision: result.revision,
        opHash: row.op_hash,
        appliedAt: input.now,
        appliedBy: input.actorId,
      };
      yield* sql`INSERT INTO sh_audit(actor_id, environment_id, request_id, event_type, entity_type, entity_id, revision)
        VALUES (${input.actorId}, ${input.environmentId}, ${input.applyKey}, ${`control.${op.type}`}, 'control_plan', ${row.id}, ${result.revision ?? row.plan_revision})`;
      yield* sql`UPDATE sh_control_plans SET state='APPLIED', apply_key=${input.applyKey}, receipt_json=${JSON.stringify(receipt)}, updated_at=${input.now} WHERE id=${row.id}`;
      return {
        ok: true as const,
        plan: view(yield* loadRow(input.environmentId, row.id)),
        replay: false,
      };
    }),
  );
  if (!outcome.ok) return yield* outcome.error;
  return { plan: outcome.plan, replay: outcome.replay };
});

const execute = Effect.fn("semanggi.control.execute")(function* (
  input: {
    readonly environmentId: string;
    readonly actorId: string;
    readonly registry: ReadonlyArray<RegistryEntry>;
    readonly now: number;
  },
  op: ControlOp,
  expected: Readonly<Record<string, number>>,
) {
  const toError = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.mapError(() => new ControlPlanError({ reason: "conflict" })));
  switch (op.type) {
    case "session.move": {
      const revision = yield* toError(
        Repository.moveSession({
          sessionId: op.sessionId,
          projectId: op.projectId,
          sectionId: op.sectionId,
          expectedRevision: expected[`session:${op.sessionId}`]!,
        }),
      );
      return {
        target: `session:${op.sessionId}`,
        changes: [`section → ${op.sectionId ?? "(project root)"}`],
        revision,
      };
    }
    case "section.rename": {
      const revision = yield* toError(
        Repository.renameSection({
          id: op.sectionId,
          name: op.name,
          expectedRevision: expected[`section:${op.sectionId}`]!,
        }),
      );
      return { target: `section:${op.sectionId}`, changes: [`name → ${op.name}`], revision };
    }
    case "section.create": {
      yield* toError(
        Repository.createSection({
          id: op.id,
          projectId: op.projectId,
          parentId: null,
          name: op.name,
        }),
      );
      return { target: `section:${op.id}`, changes: [`created ${op.name}`], revision: 1 };
    }
    case "project.create": {
      yield* toError(Repository.createProject({ id: op.id, name: op.name }));
      return { target: `project:${op.id}`, changes: [`created ${op.name}`], revision: 1 };
    }
    case "brain.apply": {
      const applied = yield* BrainMap.applyDraft({
        environmentId: input.environmentId,
        draftId: op.draftId,
        expectedHash: op.contentHash,
        actor: input.actorId,
        registry: input.registry,
        now: input.now,
      }).pipe(
        Effect.mapError(
          (e) =>
            new ControlPlanError({
              reason:
                e.reason === "conflict"
                  ? "conflict"
                  : e.reason === "expired"
                    ? "expired"
                    : "invalid",
            }),
        ),
      );
      return {
        target: `brain:${op.kind}`,
        changes: [`active ${op.kind} revision ${applied.revision}`],
        revision: applied.revision,
      };
    }
    default:
      return yield* new ControlPlanError({ reason: "capability_unavailable", detail: op.type });
  }
});
