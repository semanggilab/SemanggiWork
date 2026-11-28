// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import {
  SemanggiBrainCommandInput,
  SemanggiBrainStateInput,
  SemanggiRequestError,
  type SemanggiBrainCommandResult,
  type SemanggiBrainStateResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as BrainMap from "./BrainMap.ts";
import * as Registry from "./BrainRegistry.ts";
import * as Routing from "./Routing.ts";

const decodeState = Schema.decodeUnknownEffect(SemanggiBrainStateInput, {
  onExcessProperty: "error",
});
const decodeCommand = Schema.decodeUnknownEffect(SemanggiBrainCommandInput, {
  onExcessProperty: "error",
});
const isMapError = Schema.is(BrainMap.BrainMapError);
const isRoutingError = Schema.is(Routing.RoutingError);

const mapError = (error: unknown) => {
  if (isMapError(error)) {
    const issues = error.issues === undefined ? {} : { issues: error.issues };
    switch (error.reason) {
      case "invalid":
        return new SemanggiRequestError({ reason: "invalid_brain", ...issues });
      case "expired":
      case "hash_mismatch":
        return new SemanggiRequestError({ reason: error.reason });
      case "conflict":
      case "already_applied":
        return new SemanggiRequestError({ reason: "conflict" });
      case "not_found":
        return new SemanggiRequestError({ reason: "invalid_request" });
    }
  }
  if (isRoutingError(error))
    return new SemanggiRequestError({
      reason: error.reason === "coverage_incomplete" ? "coverage_incomplete" : "invalid_request",
    });
  return new SemanggiRequestError({ reason: "storage_error" });
};

export const readState = Effect.fn("semanggi.brain.readState")(function* (
  environmentId: string,
  providers: ReadonlyArray<ServerProvider>,
  raw: unknown,
) {
  const input = yield* decodeState(raw).pipe(
    Effect.mapError(() => new SemanggiRequestError({ reason: "invalid_request" })),
  );
  if (input.environmentId !== environmentId)
    return yield* new SemanggiRequestError({ reason: "scope_mismatch" });
  const live = Registry.buildRegistry(providers);
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.gen(function* () {
    yield* Registry.persistRegistry(environmentId, live.entries, now);
    const settings = yield* Routing.getSettings(environmentId);
    const map = yield* BrainMap.getActive(environmentId, "map");
    const bootstrap = yield* BrainMap.getActive(environmentId, "bootstrap");
    const decisions = yield* Routing.listDecisions(environmentId, 20);
    return {
      mode: settings.mode,
      allowUnknownQuota: settings.allowUnknownQuota,
      registry: live.entries.map((entry) => ({
        instanceRef: entry.instanceRef,
        driver: entry.driver,
        model: entry.model,
        efforts: entry.efforts,
        health: entry.health,
        capability: entry.capability,
        quota: entry.quota,
      })),
      map: map as SemanggiBrainStateResult["map"],
      bootstrap: bootstrap as SemanggiBrainStateResult["bootstrap"],
      managedPaths: Routing.MANAGED_DISPATCH_PATHS,
      nativeOnlyPaths: Routing.NATIVE_ONLY_PATHS,
      decisions: decisions.map((row) => {
        const detail = JSON.parse(row.detail_json) as { reason?: string };
        return {
          id: row.id,
          sessionId: row.session_id,
          path: row.path,
          mode: row.mode,
          outcome: row.outcome,
          mapRevision: row.map_revision,
          bootstrapUsed: row.bootstrap_used === 1,
          model: row.model_slug,
          effort: row.effort,
          class: row.class,
          reason: detail.reason ?? "",
          createdAt: row.created_at,
        };
      }),
    } satisfies SemanggiBrainStateResult;
  }).pipe(Effect.mapError(mapError));
});

export const runCommand = Effect.fn("semanggi.brain.command")(function* (
  environmentId: string,
  actor: string,
  providers: ReadonlyArray<ServerProvider>,
  raw: unknown,
) {
  const input = yield* decodeCommand(raw).pipe(
    Effect.mapError(() => new SemanggiRequestError({ reason: "invalid_request" })),
  );
  if (input.environmentId !== environmentId)
    return yield* new SemanggiRequestError({ reason: "scope_mismatch" });
  const live = Registry.buildRegistry(providers);
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.gen(function* () {
    switch (input.type) {
      case "draft": {
        const draft = yield* BrainMap.createDraft({
          environmentId,
          kind: input.kind,
          content: input.content,
          actor,
          registry: live.entries,
          draftId: input.draftId,
          now,
        });
        return { draft } satisfies SemanggiBrainCommandResult;
      }
      case "apply": {
        const result = yield* BrainMap.applyDraft({
          environmentId,
          draftId: input.draftId,
          expectedHash: input.expectedHash,
          actor,
          registry: live.entries,
          now,
        });
        return { revision: result.revision } satisfies SemanggiBrainCommandResult;
      }
      case "rollback": {
        const result = yield* BrainMap.rollback({
          environmentId,
          kind: input.kind,
          toRevision: input.toRevision,
          expectedActive: input.expectedActive,
          actor,
          registry: live.entries,
          now,
        });
        return { revision: result.revision } satisfies SemanggiBrainCommandResult;
      }
      case "settings": {
        yield* Routing.setSettings({
          environmentId,
          mode: input.mode,
          allowUnknownQuota: input.allowUnknownQuota,
        });
        return {} satisfies SemanggiBrainCommandResult;
      }
    }
  }).pipe(Effect.mapError(mapError));
});
