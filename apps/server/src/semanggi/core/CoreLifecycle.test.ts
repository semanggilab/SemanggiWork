// @effect-diagnostics nodeBuiltinImport:off
import { it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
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

const coreProcesses = (): number =>
  NodeFS.readdirSync("/proc")
    .filter((p) => /^\d+$/.test(p))
    .filter((p) => {
      try {
        return NodeFS.readFileSync(`/proc/${p}/cmdline`, "utf8").includes("semanggi-core-headless");
      } catch {
        return false;
      }
    }).length;

// Builds the layer inside a scope, samples the process count while it is alive, then closes the scope.
const withLayer = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const during = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(CoreLifecycle.layer);
        return coreProcesses();
      }),
    );
    return { during, after: coreProcesses() };
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const stateDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-lc-"));

live("is a no-op when SEMANGGI_CORE_BIN is not set (default: M1 path untouched)", () =>
  Effect.gen(function* () {
    const before = coreProcesses();
    const r = yield* withLayer({});
    expect(r.during).toBe(before);
  }),
);

live("starts the core inside the server scope and stops it when the scope closes", () =>
  Effect.gen(function* () {
    const before = coreProcesses();
    const r = yield* withLayer({ SEMANGGI_CORE_BIN: BIN, SEMANGGI_CORE_STATE_DIR: stateDir() });
    expect(r.during).toBe(before + 1);
    expect(r.after).toBe(before);
  }),
);

live("does not fail server startup when the core binary is broken", () =>
  Effect.gen(function* () {
    const r = yield* withLayer({
      SEMANGGI_CORE_BIN: "/nonexistent/core",
      SEMANGGI_CORE_STATE_DIR: stateDir(),
    });
    expect(r.after).toBe(r.during);
  }),
);

live("refuses to start a binary whose configured signature does not verify", () =>
  Effect.gen(function* () {
    const dir = stateDir();
    const sig = NodePath.join(dir, "bad.sig");
    NodeFS.writeFileSync(sig, "00".repeat(64));
    const before = coreProcesses();
    const r = yield* withLayer({
      SEMANGGI_CORE_BIN: BIN,
      SEMANGGI_CORE_STATE_DIR: dir,
      SEMANGGI_CORE_PUBLIC_KEY: "11".repeat(32),
      SEMANGGI_CORE_SIGNATURE_FILE: sig,
    });
    expect(r.during).toBe(before);
  }),
);
