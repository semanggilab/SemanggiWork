// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import * as NodeCrypto from "node:crypto";
import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  beginDesktopBoot,
  commitDesktopBoot,
  CURRENT_DOMAIN_SCHEMA_VERSION,
  prepareDesktopInstall,
  type DesktopUpdatePaths,
} from "@t3tools/shared/semanggiUpdate";
import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

type Environment = DesktopEnvironment.DesktopEnvironment["Service"];

const requireSecureStorage = () => {
  if (
    !Electron.safeStorage.isEncryptionAvailable() ||
    (HostProcess.Platform.defaultValue() === "linux" &&
      Electron.safeStorage.getSelectedStorageBackend() === "basic_text")
  ) {
    throw new Error("backup_key_unavailable");
  }
};

const createBackupKey = () => {
  requireSecureStorage();
  const key = NodeCrypto.randomBytes(32);
  try {
    const wrappedKey = Electron.safeStorage
      .encryptString(key.toString("base64"))
      .toString("base64");
    const unwrapped = unwrapBackupKey(wrappedKey);
    try {
      if (!NodeCrypto.timingSafeEqual(key, unwrapped))
        throw new Error("backup_key_roundtrip_failed");
    } finally {
      unwrapped.fill(0);
    }
    return { key, wrappedKey };
  } catch (error) {
    key.fill(0);
    throw error;
  }
};

const unwrapBackupKey = (wrapped: string) => {
  requireSecureStorage();
  const encoded = Electron.safeStorage.decryptString(Buffer.from(wrapped, "base64"));
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error("backup_key_invalid");
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("backup_key_invalid");
  return key;
};

const pathsOf = (environment: Environment): DesktopUpdatePaths => ({
  runtimeDir: environment.path.join(environment.baseDir, "runtime"),
  stateDir: environment.stateDir,
  backupRoot: environment.path.join(environment.baseDir, "backups"),
});

/** Backs up both Semanggi stores before the installer runs; `failed` must stop the install. */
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
        encryption: createBackupKey,
        unwrapBackupKey,
        requireAuthenticatedMarker: true,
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
        unwrapBackupKey,
        requireAuthenticatedMarker: true,
      });
    } catch {
      return { action: "needs_operator" as const, reason: "update_recovery_failed" };
    }
  });

/** Primary backend ready: the migrated stores are in use, so the update is committed. */
export const commitBoot = (environment: Environment) =>
  Effect.sync(() => {
    try {
      return commitDesktopBoot(pathsOf(environment), undefined, unwrapBackupKey, true);
    } catch {
      return false;
    }
  });
