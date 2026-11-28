// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalJsonInEffect:off
import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";

export const BRAIN_CLASSES = ["low", "medium", "high"] as const;
export type BrainClass = (typeof BRAIN_CLASSES)[number];

export interface RegistryEntry {
  /** Opaque, stable hash of the provider instance id; the only instance identifier that is stored. */
  readonly instanceRef: string;
  readonly driver: string;
  readonly model: string;
  readonly efforts: ReadonlyArray<string>;
  readonly effortId: string | null;
  readonly health: "ready" | "warning" | "error" | "disabled";
  /** `configured` means the model is in the instance catalog; it is not proof that the account may use it. */
  readonly capability: "configured" | "unavailable";
  readonly quota: "unknown" | "known";
}

/** Live-only mapping from an opaque ref back to the instance id, rebuilt from the provider snapshot. */
export interface LiveRegistry {
  readonly entries: ReadonlyArray<RegistryEntry>;
  readonly instanceIdByRef: ReadonlyMap<string, string>;
}

export const instanceRefFor = (instanceId: string) =>
  `inst_${NodeCrypto.createHash("sha256").update(`semanggi.brain:${instanceId}`).digest("hex").slice(0, 16)}`;

const EFFORT_OPTION_IDS = new Set(["effort", "reasoningEffort", "reasoning_effort"]);

/** Only fields needed for routing are copied; auth labels, e-mail, profile ids, and paths never leave the snapshot. */
export const buildRegistry = (providers: ReadonlyArray<ServerProvider>): LiveRegistry => {
  const instanceIdByRef = new Map<string, string>();
  const entries: RegistryEntry[] = [];
  for (const provider of providers) {
    const instanceRef = instanceRefFor(provider.instanceId);
    instanceIdByRef.set(instanceRef, provider.instanceId);
    const usable =
      provider.enabled &&
      provider.installed &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated";
    for (const model of provider.models) {
      const descriptor = model.capabilities?.optionDescriptors?.find(
        (candidate) =>
          candidate.type === "select" &&
          (candidate.role === "reasoning" || EFFORT_OPTION_IDS.has(candidate.id)),
      );
      const efforts =
        descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : [];
      entries.push({
        instanceRef,
        driver: provider.driver,
        model: model.slug,
        efforts,
        effortId: descriptor?.id ?? null,
        health: provider.status,
        capability: usable ? "configured" : "unavailable",
        quota: provider.usageLimits === undefined ? "unknown" : "known",
      });
    }
  }
  return { entries, instanceIdByRef };
};

/** Persists the credential-free snapshot, replacing the previous one for the environment. */
export const persistRegistry = Effect.fn("semanggi.brain.persistRegistry")(function* (
  environmentId: string,
  entries: ReadonlyArray<RegistryEntry>,
  observedAt: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM sh_brain_registry WHERE environment_id=${environmentId}`;
      for (const entry of entries) {
        yield* sql`INSERT OR REPLACE INTO sh_brain_registry(environment_id,instance_ref,driver,model_slug,effort_id,efforts_json,health,capability,quota,observed_at)
          VALUES (${environmentId},${entry.instanceRef},${entry.driver},${entry.model},${entry.effortId},${JSON.stringify(entry.efforts)},${entry.health},${entry.capability},${entry.quota},${observedAt})`;
      }
    }),
  );
});

/** A model without an effort control is addressed with the explicit sentinel `default`. */
const NO_EFFORT = "default";
export const hasEffort = (entry: RegistryEntry, effort: string) =>
  entry.efforts.length === 0 ? effort === NO_EFFORT : entry.efforts.includes(effort);
