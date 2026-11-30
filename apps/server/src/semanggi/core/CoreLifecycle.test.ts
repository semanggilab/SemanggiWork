// @effect-diagnostics nodeBuiltinImport:off
import { it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect } from "vite-plus/test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CoreLifecycle from "./CoreLifecycle.ts";

const BIN =
  process.env.SEMANGGI_CORE_BIN ??
  NodePath.resolve(
    __dirname,
    "../../../../../../semanggi-hub-core/target/debug/semanggi-core-headless",
  );
const live = it.live.skipIf(!NodeFS.existsSync(BIN)); // needs the Rust core built next to this repo

const coreProcesses = (stateDir: string): number =>
  NodeChildProcess.execFileSync("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => {
      const match = line.trim().match(/^\d+\s+(\d+)\s+(.*)$/);
      return match !== null && Number(match[1]) === process.pid && match[2]?.includes(stateDir);
    }).length;

// Builds the layer inside a scope, samples the process count while it is alive, then closes the scope.
const withLayer = (env: Record<string, string>, state: string) =>
  Effect.gen(function* () {
    const during = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(CoreLifecycle.layer);
        return coreProcesses(state);
      }),
    );
    return { during, after: coreProcesses(state) };
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const tempDirs: string[] = [];
const stateDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-lc-"));
  tempDirs.push(dir);
  return dir;
};
const journalKey = (dir: string) => {
  const path = NodePath.join(dir, "test-journal.key");
  NodeFS.writeFileSync(path, "22".repeat(32), { mode: 0o600 });
  return path;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

live("is a no-op when SEMANGGI_CORE_BIN is not set (default: M1 path untouched)", () =>
  Effect.gen(function* () {
    const state = stateDir();
    const r = yield* withLayer({ SEMANGGI_CORE_STATE_DIR: state }, state);
    expect(r.during).toBe(0);
    expect(r.after).toBe(0);
  }),
);

live("starts the core inside the server scope and stops it when the scope closes", () =>
  Effect.gen(function* () {
    const state = stateDir();
    const r = yield* withLayer(
      {
        SEMANGGI_CORE_BIN: BIN,
        SEMANGGI_CORE_STATE_DIR: state,
        SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(state),
        SEMANGGI_CORE_ALLOW_UNSIGNED_DEV: "true",
      },
      state,
    );
    expect(r.during).toBe(1);
    expect(r.after).toBe(0);
  }),
);

live("does not fail server startup when the core binary is broken", () =>
  Effect.gen(function* () {
    const state = stateDir();
    const r = yield* withLayer(
      {
        SEMANGGI_CORE_BIN: "/nonexistent/core",
        SEMANGGI_CORE_STATE_DIR: state,
        SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(state),
        SEMANGGI_CORE_ALLOW_UNSIGNED_DEV: "true",
      },
      state,
    );
    expect(r.during).toBe(0);
    expect(r.after).toBe(0);
  }),
);

live("refuses to start a binary whose configured signature does not verify", () =>
  Effect.gen(function* () {
    const dir = stateDir();
    const sig = NodePath.join(dir, "bad.sig");
    NodeFS.writeFileSync(sig, "00".repeat(64));
    const r = yield* withLayer(
      {
        SEMANGGI_CORE_BIN: BIN,
        SEMANGGI_CORE_STATE_DIR: dir,
        SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(dir),
        SEMANGGI_CORE_PUBLIC_KEY: "11".repeat(32),
        SEMANGGI_CORE_SIGNATURE_FILE: sig,
      },
      dir,
    );
    expect(r.during).toBe(0);
    expect(r.after).toBe(0);
  }),
);

live("starts a signed core without unsigned development mode", () =>
  Effect.gen(function* () {
    const dir = stateDir();
    const sign = NodePath.join(NodePath.dirname(BIN), "semanggi-sign");
    const priv = NodePath.join(dir, "test-private.key");
    const pub = NodePath.join(dir, "test-public.key");
    const sig = NodePath.join(dir, "core.sig");
    NodeChildProcess.execFileSync(sign, ["keygen", priv, pub]);
    NodeChildProcess.execFileSync(sign, ["sign", priv, BIN, sig]);
    const r = yield* withLayer(
      {
        SEMANGGI_CORE_BIN: BIN,
        SEMANGGI_CORE_STATE_DIR: dir,
        SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(dir),
        SEMANGGI_CORE_PUBLIC_KEY: NodeFS.readFileSync(pub, "utf8"),
        SEMANGGI_CORE_SIGNATURE_FILE: sig,
      },
      dir,
    );
    expect(r.during).toBe(1);
    expect(r.after).toBe(0);
  }),
);

live("does not start when only one signature setting is configured", () =>
  Effect.gen(function* () {
    const dir = stateDir();
    const sig = NodePath.join(dir, "signature");
    NodeFS.writeFileSync(sig, "00".repeat(64));
    for (const partial of [
      { SEMANGGI_CORE_PUBLIC_KEY: "11".repeat(32) },
      { SEMANGGI_CORE_SIGNATURE_FILE: sig },
    ]) {
      const r = yield* withLayer(
        {
          SEMANGGI_CORE_BIN: BIN,
          SEMANGGI_CORE_STATE_DIR: dir,
          SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(dir),
          SEMANGGI_CORE_ALLOW_UNSIGNED_DEV: "true",
          ...partial,
        },
        dir,
      );
      expect(r.during).toBe(0);
      expect(r.after).toBe(0);
    }
  }),
);

live("does not start the core without a journal key", () =>
  Effect.gen(function* () {
    const state = stateDir();
    const r = yield* withLayer({ SEMANGGI_CORE_BIN: BIN, SEMANGGI_CORE_STATE_DIR: state }, state);
    expect(r.during).toBe(0);
    expect(r.after).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(state, "journal.ndjson"))).toBe(false);
  }),
);

live("does not start an unsigned core by default", () =>
  Effect.gen(function* () {
    const state = stateDir();
    const r = yield* withLayer(
      {
        SEMANGGI_CORE_BIN: BIN,
        SEMANGGI_CORE_STATE_DIR: state,
        SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(state),
      },
      state,
    );
    expect(r.during).toBe(0);
    expect(r.after).toBe(0);
  }),
);

live("invalid unsigned mode values keep the core off without failing server startup", () =>
  Effect.gen(function* () {
    const state = stateDir();
    for (const value of ["false", "invalid"]) {
      const r = yield* withLayer(
        {
          SEMANGGI_CORE_BIN: BIN,
          SEMANGGI_CORE_STATE_DIR: state,
          SEMANGGI_CORE_JOURNAL_KEY_FILE: journalKey(state),
          SEMANGGI_CORE_ALLOW_UNSIGNED_DEV: value,
        },
        state,
      );
      expect(r.during).toBe(0);
      expect(r.after).toBe(0);
    }
  }),
);
