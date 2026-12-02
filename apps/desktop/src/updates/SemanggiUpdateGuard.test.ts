// @effect-diagnostics nodeBuiltinImport:off
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const storage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  getSelectedStorageBackend: vi.fn(() => "keychain"),
  encryptString: vi.fn((value: string) => Buffer.from(`wrapped:${value}`)),
  decryptString: vi.fn((value: Buffer) => value.toString().replace(/^wrapped:/, "")),
}));
vi.mock("electron", () => ({ safeStorage: storage }));

import { readMarker } from "@t3tools/shared/semanggiUpdate";
import * as Guard from "./SemanggiUpdateGuard.ts";

it.effect("requires working secure storage and wraps an encrypted update backup key", () => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-backup-guard-"));
  return Effect.gen(function* () {
    try {
      const stateDir = NodePath.join(baseDir, "state");
      NodeFS.mkdirSync(stateDir);
      for (const name of ["semanggi.sqlite", "statev2.sqlite"]) {
        const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, name));
        db.exec("CREATE TABLE fixture (value TEXT)");
        db.close();
      }
      const environment = {
        path: NodePath,
        baseDir,
        stateDir,
        appVersion: "1.0.0",
      } as unknown as Parameters<typeof Guard.prepareInstall>[0];
      storage.isEncryptionAvailable.mockReturnValue(false);
      assert.deepEqual(yield* Guard.prepareInstall(environment, "1.1.0"), {
        status: "failed",
        reason: "backup_key_unavailable",
      });
      assert.isNull(readMarker(NodePath.join(baseDir, "runtime")));
      storage.isEncryptionAvailable.mockReturnValue(true);
      assert.equal((yield* Guard.prepareInstall(environment, "1.1.0")).status, "prepared");
      const marker = readMarker(NodePath.join(baseDir, "runtime"));
      assert.equal(marker?.encryption, "aes-256-gcm-v1");
      assert.isTrue(NodeFS.existsSync(NodePath.join(marker!.backupDir, "manifest.enc")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(marker!.backupDir, "semanggi.sqlite")));
      assert.equal(
        (yield* Guard.beginBoot({ ...environment, appVersion: "1.1.0" })).action,
        "trial_started",
      );
      assert.isTrue(yield* Guard.commitBoot(environment));
      assert.equal(readMarker(NodePath.join(baseDir, "runtime"))?.state, "COMMITTED");
      assert.equal(
        (yield* Guard.beginBoot({ ...environment, appVersion: "1.1.0" })).action,
        "none",
      );
      const legacyMarker = {
        state: "COMMITTED",
        backupDir: marker!.backupDir,
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
        updatedAt: "2026-01-01",
      };
      const markerFile = NodePath.join(baseDir, "runtime", "update-state.json");
      NodeFS.writeFileSync(markerFile, JSON.stringify(legacyMarker));
      assert.deepEqual(yield* Guard.beginBoot({ ...environment, appVersion: "1.1.0" }), {
        action: "needs_operator",
        reason: "legacy_marker_requires_operator",
      });
      assert.deepEqual(yield* Guard.prepareInstall(environment, "1.2.0"), {
        status: "failed",
        reason: "marker_authentication_failed",
      });
      assert.isTrue(storage.encryptString.mock.calls.length > 0);
      assert.isTrue(storage.decryptString.mock.calls.length > 0);
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
      vi.clearAllMocks();
    }
  });
});
