// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import {
  beginDesktopBoot,
  commitDesktopBoot,
  CURRENT_DOMAIN_SCHEMA_VERSION,
  prepareDesktopInstall,
  type DesktopUpdatePaths,
} from "@t3tools/shared/semanggiUpdate";
import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

type Environment = DesktopEnvironment.DesktopEnvironment["Service"];

const pathsOf = (environment: Environment): DesktopUpdatePaths => ({
  runtimeDir: environment.path.join(environment.baseDir, "runtime"),
  stateDir: environment.stateDir,
  backupRoot: environment.path.join(environment.baseDir, "backups"),
});

/** Backs up both Semanggi stores before the installer runs; `failed` must stop the install. */
// A guard fault must never block startup; prepare reports it so the install can stop.
export const prepareInstall = (environment: Environment, toVersion: string) =>
  Effect.sync(() => {
    try {
      return prepareDesktopInstall(pathsOf(environment), {
        build: {
          semanggi: environment.appVersion,
          t3Tag: environment.appVersion,
          t3Commit: "desktop",
        },
        toVersion,
      });
    } catch (error) {
      return {
        status: "failed" as const,
        reason: error instanceof Error ? error.message : "guard_failed",
      };
    }
  });

/** Before any backend opens the databases: starts the trial, or restores an update that never committed. */
export const beginBoot = (environment: Environment) =>
  Effect.sync(() => {
    try {
      return beginDesktopBoot(pathsOf(environment), {
        appVersion: environment.appVersion,
        supportedDomainVersion: CURRENT_DOMAIN_SCHEMA_VERSION,
      });
    } catch {
      return { action: "none" as const };
    }
  });

/** Primary backend ready: the migrated stores are in use, so the update is committed. */
export const commitBoot = (environment: Environment) =>
  Effect.sync(() => {
    try {
      return commitDesktopBoot(pathsOf(environment));
    } catch {
      return false;
    }
  });
