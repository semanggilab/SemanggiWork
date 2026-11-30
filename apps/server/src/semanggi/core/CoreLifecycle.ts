// @effect-diagnostics nodeBuiltinImport:off
// Optional server wiring for the Rust core sidecar (PF-01). OFF unless SEMANGGI_CORE_BIN is set, so the
// native T3 provider/streaming path (M1) is untouched by default. The core is owned by the server scope:
// started on activation, stopped on shutdown, never required for the rest of the server to run.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { CoreSidecar } from "./CoreSidecar.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const binary = yield* Config.String("SEMANGGI_CORE_BIN").pipe(Config.option);
    const stateDir = yield* Config.String("SEMANGGI_CORE_STATE_DIR").pipe(Config.option);
    if (Option.isNone(binary)) return;
    if (Option.isNone(stateDir)) {
      yield* Effect.logWarning(
        "SEMANGGI_CORE_BIN is set but SEMANGGI_CORE_STATE_DIR is not; Semanggi core stays off.",
      );
      return;
    }
    const journalKeyFile = yield* Config.String("SEMANGGI_CORE_JOURNAL_KEY_FILE").pipe(
      Config.option,
    );
    if (Option.isNone(journalKeyFile)) {
      yield* Effect.logWarning("Semanggi core journal key is not configured; core stays off.");
      return;
    }
    const publicKeyHex = yield* Config.String("SEMANGGI_CORE_PUBLIC_KEY").pipe(Config.option);
    const signatureFile = yield* Config.String("SEMANGGI_CORE_SIGNATURE_FILE").pipe(Config.option);
    const unsignedSetting = yield* Config.String("SEMANGGI_CORE_ALLOW_UNSIGNED_DEV").pipe(
      Config.option,
    );
    const allowUnsignedDev = Option.isSome(unsignedSetting) && unsignedSetting.value === "true";
    if (Option.isSome(publicKeyHex) !== Option.isSome(signatureFile)) {
      yield* Effect.logWarning(
        "Semanggi core signature configuration is incomplete; core stays off.",
      );
      return;
    }
    if (Option.isNone(publicKeyHex)) {
      if (!allowUnsignedDev) {
        yield* Effect.logWarning("Semanggi core signature is required; core stays off.");
        return;
      }
      yield* Effect.logWarning("Semanggi core unsigned development mode is enabled.");
    }
    const sidecar = new CoreSidecar({
      binary: binary.value,
      stateDir: stateDir.value,
      journalKeyFile: journalKeyFile.value,
      allowUnsignedDev,
      ...(Option.isSome(publicKeyHex) && Option.isSome(signatureFile)
        ? { signature: { publicKeyHex: publicKeyHex.value, signatureFile: signatureFile.value } }
        : {}),
    });
    yield* Effect.acquireRelease(
      Effect.tryPromise(() => sidecar.ensure()).pipe(
        Effect.tap(() => Effect.logInfo("Semanggi core started")),
        // A broken core must not take the server down; report and continue without it.
        Effect.catch((error) => Effect.logWarning("Semanggi core failed to start", String(error))),
      ),
      () => Effect.promise(() => sidecar.stop()),
    );
  }),
);
