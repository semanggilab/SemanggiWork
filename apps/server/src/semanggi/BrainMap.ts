// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalJsonInEffect:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import { BRAIN_CLASSES, hasEffort, type BrainClass, type RegistryEntry } from "./BrainRegistry.ts";

const DRAFT_TTL_MS = 15 * 60 * 1000;

export type BrainKind = "map" | "bootstrap";

export interface Brain {
  readonly instanceRef: string;
  readonly model: string;
  readonly effort: string;
  readonly class: BrainClass;
}

export type BrainMapContent = { readonly [C in BrainClass]: ReadonlyArray<Brain> };
export type BootstrapContent = { readonly [C in BrainClass]: Brain | null };

export class BrainMapError extends Schema.TaggedError<BrainMapError>()("BrainMapError", {
  reason: Schema.Literals([
    "invalid",
    "not_found",
    "expired",
    "hash_mismatch",
    "conflict",
    "already_applied",
  ]),
  issues: Schema.optional(Schema.Array(Schema.String)),
}) {}

export interface BrainIssue {
  readonly path: string;
  readonly code:
    | "class_mismatch"
    | "not_configured"
    | "effort_unsupported"
    | "unavailable"
    | "duplicate"
    | "shape";
}

const brainKey = (brain: Brain) => `${brain.instanceRef}|${brain.model}|${brain.effort}`;

const canonicalBrain = (brain: Brain) => ({
  instanceRef: brain.instanceRef,
  model: brain.model,
  effort: brain.effort,
  class: brain.class,
});

const canonicalize = (kind: BrainKind, content: BrainMapContent | BootstrapContent) =>
  JSON.stringify(
    kind === "map"
      ? Object.fromEntries(
          BRAIN_CLASSES.map((c) => [
            c,
            ((content as BrainMapContent)[c] ?? []).map(canonicalBrain),
          ]),
        )
      : Object.fromEntries(
          BRAIN_CLASSES.map((c) => {
            const brain = (content as BootstrapContent)[c];
            return [c, brain ? canonicalBrain(brain) : null];
          }),
        ),
  );

const hashContent = (kind: BrainKind, canonical: string) =>
  NodeCrypto.createHash("sha256").update(`${kind}\n${canonical}`).digest("hex");

const validateBrain = (
  brain: Brain,
  bucket: BrainClass,
  path: string,
  registry: ReadonlyArray<RegistryEntry>,
  issues: BrainIssue[],
) => {
  if (brain.class !== bucket) issues.push({ path, code: "class_mismatch" });
  const entry = registry.find(
    (e) => e.instanceRef === brain.instanceRef && e.model === brain.model,
  );
  if (!entry) return issues.push({ path, code: "not_configured" });
  if (entry.capability !== "configured") issues.push({ path, code: "unavailable" });
  if (!hasEffort(entry, brain.effort)) issues.push({ path, code: "effort_unsupported" });
};

/** Strict class match: a Brain must sit in the bucket equal to its class and reference a configured model+effort. */
export const validate = (
  kind: BrainKind,
  content: BrainMapContent | BootstrapContent,
  registry: ReadonlyArray<RegistryEntry>,
): ReadonlyArray<BrainIssue> => {
  const issues: BrainIssue[] = [];
  const seen = new Set<string>();
  for (const bucket of BRAIN_CLASSES) {
    if (kind === "map") {
      const list = (content as BrainMapContent)[bucket];
      if (!Array.isArray(list)) {
        issues.push({ path: bucket, code: "shape" });
        continue;
      }
      list.forEach((brain, index) => {
        validateBrain(brain, bucket, `${bucket}[${index}]`, registry, issues);
        if (seen.has(brainKey(brain)))
          issues.push({ path: `${bucket}[${index}]`, code: "duplicate" });
        seen.add(brainKey(brain));
      });
    } else {
      const brain = (content as BootstrapContent)[bucket];
      if (brain === undefined) issues.push({ path: bucket, code: "shape" });
      else if (brain !== null) validateBrain(brain, bucket, bucket, registry, issues);
    }
  }
  return issues;
};

export interface DiffEntry {
  readonly op: "added" | "removed" | "moved";
  readonly class: BrainClass;
  readonly brain: Brain;
  readonly from?: number;
  readonly to?: number;
}

const diff = (
  kind: BrainKind,
  before: BrainMapContent | BootstrapContent | null,
  after: BrainMapContent | BootstrapContent,
): ReadonlyArray<DiffEntry> => {
  const asLists = (c: BrainMapContent | BootstrapContent | null) =>
    Object.fromEntries(
      BRAIN_CLASSES.map((cls) => {
        const value = c === null ? [] : (c as Record<BrainClass, unknown>)[cls];
        return [cls, kind === "map" ? ((value as Brain[]) ?? []) : value ? [value as Brain] : []];
      }),
    ) as unknown as Record<BrainClass, ReadonlyArray<Brain>>;
  const a = asLists(before);
  const b = asLists(after);
  const out: DiffEntry[] = [];
  for (const cls of BRAIN_CLASSES) {
    const oldKeys = a[cls].map(brainKey);
    const newKeys = b[cls].map(brainKey);
    b[cls].forEach((brain, to) => {
      const from = oldKeys.indexOf(brainKey(brain));
      if (from === -1) out.push({ op: "added", class: cls, brain, to });
      else if (from !== to) out.push({ op: "moved", class: cls, brain, from, to });
    });
    a[cls].forEach((brain, from) => {
      if (!newKeys.includes(brainKey(brain))) out.push({ op: "removed", class: cls, brain, from });
    });
  }
  return out;
};

interface RevisionRow {
  readonly id: number;
  readonly content: string;
  readonly content_hash: string;
  readonly parent_revision: number | null;
}

export const getActive = Effect.fn("semanggi.brain.getActive")(function* (
  environmentId: string,
  kind: BrainKind,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    yield* sql<RevisionRow>`SELECT r.id,r.content,r.content_hash,r.parent_revision FROM sh_brain_active a
    JOIN sh_brain_revisions r ON r.id=a.revision_id WHERE a.environment_id=${environmentId} AND a.kind=${kind}`;
  const row = rows[0];
  return row
    ? {
        revision: row.id,
        parentRevision: row.parent_revision,
        contentHash: row.content_hash,
        content: JSON.parse(row.content) as BrainMapContent | BootstrapContent,
      }
    : null;
});

export const createDraft = Effect.fn("semanggi.brain.createDraft")(function* (input: {
  readonly environmentId: string;
  readonly kind: BrainKind;
  readonly content: BrainMapContent | BootstrapContent;
  readonly actor: string;
  readonly registry: ReadonlyArray<RegistryEntry>;
  readonly draftId: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const issues = validate(input.kind, input.content, input.registry);
  if (issues.length)
    return yield* new BrainMapError({
      reason: "invalid",
      issues: issues.map((i) => `${i.path}:${i.code}`),
    });
  const canonical = canonicalize(input.kind, input.content);
  const hash = hashContent(input.kind, canonical);
  const active = yield* getActive(input.environmentId, input.kind);
  const expiresAt = input.now + DRAFT_TTL_MS;
  yield* sql`INSERT INTO sh_brain_drafts(id,environment_id,kind,base_revision,content,content_hash,created_by,expires_at)
    VALUES (${input.draftId},${input.environmentId},${input.kind},${active?.revision ?? 0},${canonical},${hash},${input.actor},${expiresAt})`;
  return {
    draftId: input.draftId,
    baseRevision: active?.revision ?? 0,
    contentHash: hash,
    expiresAt,
    diff: diff(input.kind, active?.content ?? null, JSON.parse(canonical)),
  };
});

const insertRevision = Effect.fn("semanggi.brain.insertRevision")(function* (input: {
  readonly environmentId: string;
  readonly kind: BrainKind;
  readonly canonical: string;
  readonly hash: string;
  readonly parent: number | null;
  readonly rollbackOf: number | null;
  readonly actor: string;
  readonly approvedHash: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    id: number;
  }>`INSERT INTO sh_brain_revisions(environment_id,kind,content,content_hash,parent_revision,rollback_of,approved_by,approved_hash,created_at)
    VALUES (${input.environmentId},${input.kind},${input.canonical},${input.hash},${input.parent},${input.rollbackOf},${input.actor},${input.approvedHash},${input.now}) RETURNING id`;
  const id = rows[0]!.id;
  yield* sql`INSERT INTO sh_brain_active(environment_id,kind,revision_id) VALUES (${input.environmentId},${input.kind},${id})
    ON CONFLICT(environment_id,kind) DO UPDATE SET revision_id=excluded.revision_id`;
  return id;
});

/** Approval is the caller's explicit `expectedHash`; it only applies to this draft hash on the revision it was based on. */
export const applyDraft = Effect.fn("semanggi.brain.applyDraft")(function* (input: {
  readonly environmentId: string;
  readonly draftId: string;
  readonly expectedHash: string;
  readonly actor: string;
  readonly registry: ReadonlyArray<RegistryEntry>;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const drafts = yield* sql<{
        kind: BrainKind;
        base_revision: number;
        content: string;
        content_hash: string;
        expires_at: number;
        applied_at: number | null;
      }>`SELECT kind,base_revision,content,content_hash,expires_at,applied_at FROM sh_brain_drafts
        WHERE id=${input.draftId} AND environment_id=${input.environmentId}`;
      const draft = drafts[0];
      if (!draft) return yield* new BrainMapError({ reason: "not_found" });
      if (draft.applied_at !== null) return yield* new BrainMapError({ reason: "already_applied" });
      if (draft.expires_at <= input.now) return yield* new BrainMapError({ reason: "expired" });
      if (draft.content_hash !== input.expectedHash)
        return yield* new BrainMapError({ reason: "hash_mismatch" });
      const active = yield* getActive(input.environmentId, draft.kind);
      if ((active?.revision ?? 0) !== draft.base_revision)
        return yield* new BrainMapError({ reason: "conflict" });
      const issues = validate(draft.kind, JSON.parse(draft.content), input.registry);
      if (issues.length)
        return yield* new BrainMapError({
          reason: "invalid",
          issues: issues.map((i) => `${i.path}:${i.code}`),
        });
      const revision = yield* insertRevision({
        environmentId: input.environmentId,
        kind: draft.kind,
        canonical: draft.content,
        hash: draft.content_hash,
        parent: active?.revision ?? null,
        rollbackOf: null,
        actor: input.actor,
        approvedHash: input.expectedHash,
        now: input.now,
      });
      yield* sql`UPDATE sh_brain_drafts SET applied_at=${input.now} WHERE id=${input.draftId}`;
      return { revision };
    }),
  );
});

/** Rollback never rewinds history: it writes the old content as a new revision that points at it. */
export const rollback = Effect.fn("semanggi.brain.rollback")(function* (input: {
  readonly environmentId: string;
  readonly kind: BrainKind;
  readonly toRevision: number;
  readonly expectedActive: number;
  readonly actor: string;
  readonly registry: ReadonlyArray<RegistryEntry>;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const active = yield* getActive(input.environmentId, input.kind);
      if ((active?.revision ?? 0) !== input.expectedActive)
        return yield* new BrainMapError({ reason: "conflict" });
      const rows =
        yield* sql<RevisionRow>`SELECT id,content,content_hash,parent_revision FROM sh_brain_revisions
        WHERE id=${input.toRevision} AND environment_id=${input.environmentId} AND kind=${input.kind}`;
      const old = rows[0];
      if (!old) return yield* new BrainMapError({ reason: "not_found" });
      const issues = validate(input.kind, JSON.parse(old.content), input.registry);
      if (issues.length)
        return yield* new BrainMapError({
          reason: "invalid",
          issues: issues.map((i) => `${i.path}:${i.code}`),
        });
      const revision = yield* insertRevision({
        environmentId: input.environmentId,
        kind: input.kind,
        canonical: old.content,
        hash: old.content_hash,
        parent: active?.revision ?? null,
        rollbackOf: old.id,
        actor: input.actor,
        approvedHash: old.content_hash,
        now: input.now,
      });
      return { revision };
    }),
  );
});
