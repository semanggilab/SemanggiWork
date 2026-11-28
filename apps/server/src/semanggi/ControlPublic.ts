// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import {
  SemanggiControlCommandInput,
  SemanggiRequestError,
  type SemanggiControlResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import * as BrainEvidence from "./BrainEvidence.ts";
import * as BrainMap from "./BrainMap.ts";
import * as Registry from "./BrainRegistry.ts";
import {
  UNAVAILABLE_DOMAINS,
  isReadOp,
  resolveControlCommand,
  type ControlOp,
  type ControlSnapshot,
} from "./Control.ts";
import * as Plans from "./ControlPlans.ts";
import * as Repository from "./Repository.ts";
import * as Routing from "./Routing.ts";

/**
 * T3-SH-053: thin transport-facing layer for the control plane. Reads are scoped to this
 * environment; domains without an adapter report CAPABILITY_UNAVAILABLE instead of empty results.
 */

const decode = Schema.decodeUnknownEffect(SemanggiControlCommandInput, {
  onExcessProperty: "error",
});
const isPlanError = Schema.is(Plans.ControlPlanError);
const isMapError = Schema.is(BrainMap.BrainMapError);
const isEvidenceError = Schema.is(BrainEvidence.EvidenceError);
const isRequestError = Schema.is(SemanggiRequestError);
const isValidation = Schema.is(Repository.SemanggiValidationError);

const mapError = (error: unknown): SemanggiRequestError => {
  if (isRequestError(error)) return error;
  if (isPlanError(error)) {
    switch (error.reason) {
      case "expired":
        return new SemanggiRequestError({ reason: "expired" });
      case "hash_mismatch":
      case "revision_mismatch":
        return new SemanggiRequestError({ reason: "hash_mismatch" });
      case "conflict":
      case "invalid_state":
        return new SemanggiRequestError({ reason: "conflict" });
      case "approval_required":
        return new SemanggiRequestError({ reason: "approval_required" });
      case "actor_mismatch":
        return new SemanggiRequestError({ reason: "forbidden" });
      case "capability_unavailable":
        return new SemanggiRequestError({ reason: "capability_unavailable" });
      default:
        return new SemanggiRequestError({ reason: "invalid_request" });
    }
  }
  if (isMapError(error))
    return new SemanggiRequestError({
      reason:
        error.reason === "invalid"
          ? "invalid_brain"
          : error.reason === "expired"
            ? "expired"
            : "conflict",
      ...(error.issues === undefined ? {} : { issues: error.issues }),
    });
  if (isEvidenceError(error)) return new SemanggiRequestError({ reason: "invalid_request" });
  if (isValidation(error)) return new SemanggiRequestError({ reason: "invalid_request" });
  return new SemanggiRequestError({ reason: "storage_error" });
};

const loadSnapshot = Effect.fn("semanggi.control.snapshot")(function* (
  currentSessionId: string | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* sql<{
    id: string;
    name: string;
  }>`SELECT id, name FROM sh_projects WHERE archived_at IS NULL ORDER BY normalized_name, id`;
  const sections = yield* sql<{
    id: string;
    project_id: string;
    parent_id: string | null;
    name: string;
  }>`
    SELECT id, project_id, parent_id, name FROM sh_sections ORDER BY depth, position, id`;
  const sessions = yield* sql<{ id: string; project_id: string; section_id: string | null }>`
    SELECT id, project_id, section_id FROM sh_sessions ORDER BY id`;
  return {
    projects,
    sections: sections.map((s) => ({
      id: s.id,
      projectId: s.project_id,
      parentId: s.parent_id,
      name: s.name,
    })),
    sessions: sessions.map((s) => ({ id: s.id, projectId: s.project_id, sectionId: s.section_id })),
    currentSessionId,
    newId: () => NodeCrypto.randomUUID(),
  } satisfies ControlSnapshot;
});

/** Capability table shown by the UI. `unavailable` domains have no adapter and are never silently empty. */
const CAPABILITIES = [
  { domain: "project", status: "available" },
  { domain: "section", status: "available" },
  { domain: "session", status: "available" },
  { domain: "model", status: "read_only" },
  { domain: "provider", status: "read_only" },
  { domain: "brain", status: "available" },
  { domain: "runtime", status: "read_only" },
  ...UNAVAILABLE_DOMAINS.map((domain) => ({ domain, status: "unavailable" as const })),
] as const;

const runRead = Effect.fn("semanggi.control.read")(function* (
  environmentId: string,
  op: ControlOp,
  providers: ReadonlyArray<ServerProvider>,
) {
  const sql = yield* SqlClient.SqlClient;
  switch (op.type) {
    case "project.list":
      return { rows: yield* Repository.listProjects() };
    case "section.list":
      return { rows: yield* Repository.listSections(op.projectId) };
    case "session.list": {
      const rows = yield* Repository.listSessions(op.projectId);
      return {
        rows: op.sectionId === null ? rows : rows.filter((r) => r.section_id === op.sectionId),
      };
    }
    case "model.list": {
      const live = Registry.buildRegistry(providers);
      return {
        rows: live.entries.map((e) => ({
          model: e.model,
          driver: e.driver,
          efforts: e.efforts,
          capability: e.capability,
          health: e.health,
          quota: e.quota,
        })),
      };
    }
    case "provider.list": {
      const live = Registry.buildRegistry(providers);
      const drivers = new Map<string, { driver: string; models: number; health: string }>();
      for (const e of live.entries) {
        const cur = drivers.get(e.instanceRef) ?? { driver: e.driver, models: 0, health: e.health };
        drivers.set(e.instanceRef, { ...cur, models: cur.models + 1 });
      }
      return { rows: [...drivers.entries()].map(([instanceRef, v]) => ({ instanceRef, ...v })) };
    }
    case "brain.inspect": {
      const map = yield* BrainMap.getActive(environmentId, "map");
      const settings = yield* Routing.getSettings(environmentId);
      return {
        rows: [
          { mode: settings.mode, mapRevision: map?.revision ?? null, map: map?.content ?? null },
        ],
      };
    }
    case "runtime.status": {
      const counts = yield* sql<{ projects: number; sessions: number }>`
        SELECT (SELECT COUNT(*) FROM sh_projects WHERE archived_at IS NULL) AS projects, (SELECT COUNT(*) FROM sh_sessions) AS sessions`;
      return { rows: counts };
    }
    default:
      return yield* new Plans.ControlPlanError({ reason: "invalid" });
  }
});

export const runControl = Effect.fn("semanggi.control.command")(function* (
  environmentId: string,
  actor: string,
  providers: ReadonlyArray<ServerProvider>,
  raw: unknown,
) {
  const input = yield* decode(raw).pipe(
    Effect.mapError(() => new SemanggiRequestError({ reason: "invalid_request" })),
  );
  if (input.environmentId !== environmentId)
    return yield* new SemanggiRequestError({ reason: "scope_mismatch" });
  const now = yield* Clock.currentTimeMillis;
  const live = Registry.buildRegistry(providers);
  return yield* Effect.gen(function* () {
    switch (input.type) {
      case "interpret": {
        const snapshot = yield* loadSnapshot(input.currentSessionId ?? null);
        const resolved = resolveControlCommand(input.utterance, snapshot);
        switch (resolved.status) {
          case "ambiguous":
            return {
              kind: "ambiguous",
              summary: resolved.query,
              data: { field: resolved.field, candidates: resolved.candidates },
            } satisfies SemanggiControlResult;
          case "not_found":
            return {
              kind: "not_found",
              summary: resolved.query,
              data: { field: resolved.field },
            } satisfies SemanggiControlResult;
          case "unsupported":
            return {
              kind: "unsupported",
              summary: resolved.domain,
              data: { code: resolved.code, domain: resolved.domain },
            } satisfies SemanggiControlResult;
          case "underspecified":
            return {
              kind: "underspecified",
              data: { reason: resolved.reason },
            } satisfies SemanggiControlResult;
          case "exact": {
            if (isReadOp(resolved.op)) {
              const result = yield* runRead(environmentId, resolved.op, providers);
              return {
                kind: "read",
                summary: resolved.summary,
                data: { op: resolved.op.type, ...result },
              } satisfies SemanggiControlResult;
            }
            const plan = yield* Plans.propose({
              environmentId,
              actorId: actor,
              planId: NodeCrypto.randomUUID(),
              op: resolved.op,
              summary: resolved.summary,
              now,
            });
            if (!plan.requiresApproval) {
              const applied = yield* Plans.apply({
                environmentId,
                actorId: actor,
                planId: plan.id,
                applyKey: `auto:${plan.id}`,
                registry: live.entries,
                now,
              });
              return {
                kind: "applied",
                summary: resolved.summary,
                data: applied.plan,
              } satisfies SemanggiControlResult;
            }
            return {
              kind: "plan",
              summary: resolved.summary,
              data: plan,
            } satisfies SemanggiControlResult;
          }
        }
        return { kind: "underspecified" } satisfies SemanggiControlResult;
      }
      case "plans":
        return {
          kind: "plans",
          data: {
            plans: yield* Plans.listPlans(environmentId, actor, now),
            capabilities: CAPABILITIES,
          },
        } satisfies SemanggiControlResult;
      case "approve": {
        const plan = yield* Plans.approve({
          environmentId,
          actorId: actor,
          planId: input.planId,
          expectedHash: input.expectedHash,
          expectedPlanRevision: input.expectedPlanRevision,
          now,
        });
        return { kind: "plan", summary: plan.summary, data: plan } satisfies SemanggiControlResult;
      }
      case "apply": {
        const applied = yield* Plans.apply({
          environmentId,
          actorId: actor,
          planId: input.planId,
          applyKey: input.applyKey,
          registry: live.entries,
          now,
        });
        return {
          kind: "applied",
          summary: applied.plan.summary,
          data: applied.plan,
        } satisfies SemanggiControlResult;
      }
      case "reject": {
        const plan = yield* Plans.reject({
          environmentId,
          actorId: actor,
          planId: input.planId,
          now,
        });
        return { kind: "plan", summary: plan.summary, data: plan } satisfies SemanggiControlResult;
      }
      case "evidence.submit": {
        yield* BrainEvidence.submit({
          environmentId,
          actor,
          now,
          evidence: {
            id: input.evidenceId,
            sourceKind: input.sourceKind,
            claim: input.claim,
            sourceRef: input.sourceRef,
            observedAt: input.observedAt,
            class: input.class,
            instanceRef: input.instanceRef,
            model: input.model,
            effort: input.effort,
          },
        });
        return {
          kind: "evidence",
          data: { evidence: yield* BrainEvidence.list(environmentId, live.entries, now) },
        } satisfies SemanggiControlResult;
      }
      case "evidence.list":
        return {
          kind: "evidence",
          data: { evidence: yield* BrainEvidence.list(environmentId, live.entries, now) },
        } satisfies SemanggiControlResult;
      case "evidence.propose": {
        const built = yield* BrainEvidence.buildDraftFromEvidence({
          environmentId,
          actor,
          evidenceIds: input.evidenceIds,
          registry: live.entries,
          draftId: input.draftId,
          now,
        });
        const plan = yield* Plans.propose({
          environmentId,
          actorId: actor,
          planId: input.planId,
          op: {
            type: "brain.apply",
            draftId: input.draftId,
            kind: "map",
            contentHash: built.draft.contentHash,
            evidenceIds: built.included,
          },
          summary: `Apply Brain Map draft from ${built.included.length} evidence item(s)`,
          now,
        });
        return {
          kind: "brain_proposal",
          summary: plan.summary,
          data: { plan, ...built },
        } satisfies SemanggiControlResult;
      }
    }
  }).pipe(Effect.mapError(mapError));
});
