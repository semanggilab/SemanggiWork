import * as Schema from "effect/Schema";
import { PositiveInt } from "./baseSchemas.ts";

// Match the published JSON Schema: identifiers are non-empty and are not transformed.
const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

export const SemanggiMode = Schema.Literals(["work", "code"]);
export type SemanggiMode = typeof SemanggiMode.Type;

export const SemanggiScope = Schema.Struct({
  environmentId: NonEmptyString,
  projectId: NonEmptyString,
});

export const SemanggiSessionMove = Schema.Struct({
  requestId: NonEmptyString,
  idempotencyKey: NonEmptyString,
  scope: SemanggiScope,
  expectedRevision: PositiveInt,
  operation: Schema.Struct({
    type: Schema.Literal("session.move"),
    sessionId: NonEmptyString,
    projectId: NonEmptyString,
    sectionId: Schema.NullOr(NonEmptyString),
  }),
});
export type SemanggiSessionMove = typeof SemanggiSessionMove.Type;

/** Reject unknown properties at every level, as required by mutation.schema.json. */
export const decodeSemanggiSessionMove = Schema.decodeUnknownSync(SemanggiSessionMove, {
  onExcessProperty: "error",
});

export const SemanggiCapabilities = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  sessions: Schema.Boolean,
  ingestion: Schema.Boolean,
  search: Schema.Boolean,
});

export const SemanggiProject = Schema.Struct({
  id: NonEmptyString,
  name: Schema.String,
  revision: PositiveInt,
});
export const SemanggiSection = Schema.Struct({
  id: NonEmptyString,
  parentId: Schema.NullOr(NonEmptyString),
  name: Schema.String,
  depth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  revision: PositiveInt,
});
export const SemanggiWorkspaceLink = Schema.Struct({
  projectId: NonEmptyString,
  t3ProjectId: NonEmptyString,
  isDefault: Schema.Boolean,
});
export const SemanggiCatalog = Schema.Struct({
  projects: Schema.Array(SemanggiProject),
  workspaceLinks: Schema.Array(SemanggiWorkspaceLink),
  sectionsByProject: Schema.Array(
    Schema.Struct({ projectId: NonEmptyString, sections: Schema.Array(SemanggiSection) }),
  ),
  sessions: Schema.Array(
    Schema.Struct({
      sessionId: NonEmptyString,
      projectId: NonEmptyString,
      sectionId: Schema.NullOr(NonEmptyString),
      mode: SemanggiMode,
      revision: PositiveInt,
      threadId: NonEmptyString,
    }),
  ),
});

export const SemanggiDomainMutation = Schema.Union([
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("project.create"),
    id: NonEmptyString,
    name: NonEmptyString,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("project.rename"),
    id: NonEmptyString,
    name: NonEmptyString,
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("project.archive"),
    id: NonEmptyString,
    archived: Schema.Boolean,
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("section.create"),
    id: NonEmptyString,
    projectId: NonEmptyString,
    parentId: Schema.NullOr(NonEmptyString),
    name: NonEmptyString,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("section.rename"),
    id: NonEmptyString,
    name: NonEmptyString,
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("section.move"),
    id: NonEmptyString,
    parentId: Schema.NullOr(NonEmptyString),
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("section.delete"),
    id: NonEmptyString,
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("section.reorder"),
    id: NonEmptyString,
    direction: Schema.Literals(["up", "down"]),
    expectedRevision: PositiveInt,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("workspace.link"),
    projectId: NonEmptyString,
    t3ProjectId: NonEmptyString,
    isDefault: Schema.Boolean,
  }),
  Schema.Struct({
    requestId: NonEmptyString,
    type: Schema.Literal("workspace.unlink"),
    projectId: NonEmptyString,
    t3ProjectId: NonEmptyString,
  }),
]);
export type SemanggiDomainMutation = typeof SemanggiDomainMutation.Type;
export const SemanggiDomainMutationResult = Schema.Struct({ revision: PositiveInt });

export class SemanggiRequestError extends Schema.TaggedError<SemanggiRequestError>()(
  "SemanggiRequestError",
  {
    reason: Schema.Literals([
      "invalid_request",
      "scope_mismatch",
      "conflict",
      "storage_error",
      "expired",
      "hash_mismatch",
      "invalid_brain",
      "coverage_incomplete",
      "capability_unavailable",
      "approval_required",
      "forbidden",
    ]),
    issues: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {}

export const SemanggiSessionMoveResult = Schema.Struct({ revision: PositiveInt });

export const SemanggiCreateThreadInput = Schema.Struct({
  requestId: NonEmptyString,
  idempotencyKey: NonEmptyString,
  scope: SemanggiScope,
  sessionId: NonEmptyString,
  commandId: NonEmptyString,
  threadId: NonEmptyString,
  sectionId: Schema.NullOr(NonEmptyString),
  mode: SemanggiMode,
  nativeCommandJson: NonEmptyString.check(Schema.isMaxLength(131072)),
});
export type SemanggiCreateThreadInput = typeof SemanggiCreateThreadInput.Type;

export const SemanggiCreateStatusInput = Schema.Struct({
  scope: SemanggiScope,
  idempotencyKey: NonEmptyString,
});

export const SemanggiCreateStatus = Schema.Struct({
  state: Schema.Literals([
    "PREPARED",
    "DISPATCHED",
    "NATIVE_CONFIRMED",
    "BOUND",
    "REJECTED",
    "NEEDS_RECONCILIATION",
  ]),
  sessionId: NonEmptyString,
  threadId: NonEmptyString,
  revision: PositiveInt,
});
export type SemanggiCreateStatus = typeof SemanggiCreateStatus.Type;

export const SemanggiPendingCreatesInput = Schema.Struct({
  scope: SemanggiScope,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  afterKey: Schema.optionalKey(NonEmptyString),
});
export const SemanggiPendingCreatesResult = Schema.Struct({
  operations: Schema.Array(
    Schema.Struct({ idempotencyKey: NonEmptyString, status: SemanggiCreateStatus }),
  ),
  hasMore: Schema.Boolean,
});
export type SemanggiPendingCreatesResult = typeof SemanggiPendingCreatesResult.Type;

export const SemanggiSearchInput = Schema.Struct({
  environmentId: NonEmptyString,
  projectId: Schema.NullOr(NonEmptyString),
  query: NonEmptyString.check(Schema.isMaxLength(200)),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
});

export const SemanggiSearchResult = Schema.Struct({
  matches: Schema.Array(
    Schema.Struct({
      sessionId: NonEmptyString,
      threadId: NonEmptyString,
      projectId: NonEmptyString,
      mode: SemanggiMode,
      title: Schema.String,
      source: Schema.Literals(["title", "user", "assistant", "semantic"]),
      messageId: Schema.optionalKey(NonEmptyString),
      freshness: Schema.Literals(["fresh", "pending", "unknown"]),
    }),
  ),
  coverage: Schema.Literal("partial"),
  semanticState: Schema.optionalKey(Schema.Literals(["available", "partial", "unavailable"])),
  syncState: Schema.Literals(["UNINITIALIZED", "CATCHING_UP", "LIVE", "RECONCILING"]),
});
export type SemanggiSearchResult = typeof SemanggiSearchResult.Type;

export const SemanggiContextSendInput = Schema.Struct({
  environmentId: NonEmptyString,
  projectId: NonEmptyString,
  targetSessionId: NonEmptyString,
  sourceSessionId: NonEmptyString,
  request: NonEmptyString.check(Schema.isMaxLength(16000)),
  messageId: NonEmptyString,
  mode: Schema.Literals(["portable", "native"]),
});
export const SemanggiContextSendResult = Schema.Struct({
  commandId: NonEmptyString,
  state: Schema.Literals(["ACCEPTED", "NEEDS_RECONCILIATION", "DISPATCHED"]),
  replayed: Schema.Boolean,
});
export type SemanggiContextSendResult = typeof SemanggiContextSendResult.Type;
export const SemanggiSourceAdmissionInput = Schema.Struct({
  environmentId: NonEmptyString,
  sessionId: NonEmptyString,
  state: Schema.Literals(["allowed", "redacted", "excluded", "secret"]),
});
export const SemanggiSourceAdmissionResult = Schema.Struct({
  changed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SemanggiSourceAdmissionResult = typeof SemanggiSourceAdmissionResult.Type;
export const SemanggiContextLineageInput = Schema.Struct({
  environmentId: NonEmptyString,
  sessionId: NonEmptyString,
});
export const SemanggiContextLineageResult = Schema.Struct({
  dispatches: Schema.Array(
    Schema.Struct({
      snapshotId: NonEmptyString,
      commandId: NonEmptyString,
      mode: Schema.Literals(["portable", "native"]),
      state: Schema.Literals(["ACCEPTED", "NEEDS_RECONCILIATION", "DISPATCHED"]),
    }),
  ),
});
export type SemanggiContextLineageResult = typeof SemanggiContextLineageResult.Type;

export const SemanggiOpenSourceInput = Schema.Struct({
  environmentId: NonEmptyString,
  projectId: Schema.NullOr(NonEmptyString),
  sessionId: NonEmptyString,
  messageId: Schema.optionalKey(NonEmptyString),
});
export const SemanggiOpenSourceResult = Schema.Struct({
  sessionId: NonEmptyString,
  threadId: NonEmptyString,
  projectId: NonEmptyString,
  mode: SemanggiMode,
  sourceSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  messageId: Schema.optionalKey(NonEmptyString),
});
export type SemanggiOpenSourceResult = typeof SemanggiOpenSourceResult.Type;

export const SemanggiBrainClass = Schema.Literals(["low", "medium", "high"]);
export type SemanggiBrainClass = typeof SemanggiBrainClass.Type;
export const SemanggiBrain = Schema.Struct({
  instanceRef: NonEmptyString,
  model: NonEmptyString,
  effort: NonEmptyString,
  class: SemanggiBrainClass,
});
export type SemanggiBrain = typeof SemanggiBrain.Type;
export const SemanggiBrainKind = Schema.Literals(["map", "bootstrap"]);
export const SemanggiBrainMapContent = Schema.Struct({
  low: Schema.Array(SemanggiBrain),
  medium: Schema.Array(SemanggiBrain),
  high: Schema.Array(SemanggiBrain),
});
export const SemanggiBootstrapContent = Schema.Struct({
  low: Schema.NullOr(SemanggiBrain),
  medium: Schema.NullOr(SemanggiBrain),
  high: Schema.NullOr(SemanggiBrain),
});

export const SemanggiBrainStateInput = Schema.Struct({ environmentId: NonEmptyString });
const SemanggiBrainRevision = <C extends Schema.Top>(content: C) =>
  Schema.NullOr(
    Schema.Struct({
      revision: PositiveInt,
      parentRevision: Schema.NullOr(PositiveInt),
      contentHash: NonEmptyString,
      content,
    }),
  );
export const SemanggiBrainStateResult = Schema.Struct({
  mode: Schema.Literals(["manual", "auto"]),
  allowUnknownQuota: Schema.Boolean,
  registry: Schema.Array(
    Schema.Struct({
      instanceRef: NonEmptyString,
      driver: NonEmptyString,
      model: NonEmptyString,
      efforts: Schema.Array(NonEmptyString),
      health: Schema.Literals(["ready", "warning", "error", "disabled"]),
      capability: Schema.Literals(["configured", "unavailable"]),
      quota: Schema.Literals(["unknown", "known"]),
    }),
  ),
  map: SemanggiBrainRevision(SemanggiBrainMapContent),
  bootstrap: SemanggiBrainRevision(SemanggiBootstrapContent),
  managedPaths: Schema.Array(NonEmptyString),
  nativeOnlyPaths: Schema.Array(NonEmptyString),
  decisions: Schema.Array(
    Schema.Struct({
      id: NonEmptyString,
      sessionId: NonEmptyString,
      path: NonEmptyString,
      mode: Schema.Literals(["manual", "auto"]),
      outcome: Schema.Literals(["MANUAL", "SELECTED", "REJECTED"]),
      mapRevision: Schema.NullOr(Schema.Int),
      bootstrapUsed: Schema.Boolean,
      model: Schema.NullOr(Schema.String),
      effort: Schema.NullOr(Schema.String),
      class: Schema.NullOr(SemanggiBrainClass),
      reason: Schema.String,
      createdAt: Schema.Int,
    }),
  ),
});
export type SemanggiBrainStateResult = typeof SemanggiBrainStateResult.Type;

export const SemanggiBrainCommandInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("draft"),
    environmentId: NonEmptyString,
    draftId: NonEmptyString,
    kind: Schema.Literal("map"),
    content: SemanggiBrainMapContent,
  }),
  Schema.Struct({
    type: Schema.Literal("draft"),
    environmentId: NonEmptyString,
    draftId: NonEmptyString,
    kind: Schema.Literal("bootstrap"),
    content: SemanggiBootstrapContent,
  }),
  Schema.Struct({
    type: Schema.Literal("apply"),
    environmentId: NonEmptyString,
    draftId: NonEmptyString,
    expectedHash: NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("rollback"),
    environmentId: NonEmptyString,
    kind: SemanggiBrainKind,
    toRevision: PositiveInt,
    expectedActive: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("settings"),
    environmentId: NonEmptyString,
    mode: Schema.Literals(["manual", "auto"]),
    allowUnknownQuota: Schema.Boolean,
  }),
]);
export const SemanggiBrainCommandResult = Schema.Struct({
  revision: Schema.optionalKey(PositiveInt),
  draft: Schema.optionalKey(
    Schema.Struct({
      draftId: NonEmptyString,
      baseRevision: Schema.Int,
      contentHash: NonEmptyString,
      expiresAt: Schema.Int,
      diff: Schema.Array(
        Schema.Struct({
          op: Schema.Literals(["added", "removed", "moved"]),
          class: SemanggiBrainClass,
          brain: SemanggiBrain,
          from: Schema.optionalKey(Schema.Int),
          to: Schema.optionalKey(Schema.Int),
        }),
      ),
    }),
  ),
  issues: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SemanggiBrainCommandResult = typeof SemanggiBrainCommandResult.Type;

const ControlEnv = { environmentId: NonEmptyString };
export const SemanggiControlCommandInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interpret"),
    ...ControlEnv,
    utterance: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
    currentSessionId: Schema.optionalKey(NonEmptyString),
  }),
  Schema.Struct({ type: Schema.Literal("plans"), ...ControlEnv }),
  Schema.Struct({
    type: Schema.Literal("approve"),
    ...ControlEnv,
    planId: NonEmptyString,
    expectedHash: NonEmptyString,
    expectedPlanRevision: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("apply"),
    ...ControlEnv,
    planId: NonEmptyString,
    applyKey: NonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("reject"), ...ControlEnv, planId: NonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("evidence.submit"),
    ...ControlEnv,
    evidenceId: NonEmptyString,
    sourceKind: Schema.Literals(["model_research", "benchmark", "manual"]),
    claim: NonEmptyString,
    sourceRef: NonEmptyString,
    observedAt: Schema.Int,
    class: SemanggiBrainClass,
    instanceRef: NonEmptyString,
    model: NonEmptyString,
    effort: NonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("evidence.list"), ...ControlEnv }),
  Schema.Struct({
    type: Schema.Literal("evidence.propose"),
    ...ControlEnv,
    planId: NonEmptyString,
    draftId: NonEmptyString,
    evidenceIds: Schema.Array(NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
]);
export type SemanggiControlCommandInput = typeof SemanggiControlCommandInput.Type;

export const SemanggiControlResult = Schema.Struct({
  kind: Schema.Literals([
    "read",
    "plan",
    "applied",
    "ambiguous",
    "not_found",
    "unsupported",
    "underspecified",
    "plans",
    "evidence",
    "brain_proposal",
  ]),
  summary: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Unknown),
});
export type SemanggiControlResult = typeof SemanggiControlResult.Type;
