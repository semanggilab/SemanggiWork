import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { compileContext, type ContextSource } from "./ContextCompiler.ts";
import * as Dispatch from "./ContextDispatch.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as Storage from "./Storage.ts";

const source: ContextSource = {
  id: "src",
  kind: "summary",
  text: "decision: use hybrid ranking",
  environmentId: "env",
  projectId: "p",
  sessionId: "other-session",
  revision: 1,
  hash: "h",
  admission: "allowed",
};
const snapshot = (requestRef: string) =>
  compileContext({
    environmentId: "env",
    projectId: "p",
    sessionId: "s",
    threadId: "t",
    requestRef,
    systemInstructions: "sys",
    policyInstructions: "use only the cited sources",
    request: "continue the task",
    policyRevision: 1,
    mapRevision: null,
    modelLimit: 4000,
    policyLimit: 4000,
    profileLimit: 4000,
    outputReserve: 10,
    providerOverhead: 10,
    createdAt: 100,
    expiresAt: 200,
    sources: [source],
  });
const current = (admission: ContextSource["admission"] = "allowed") => ({
  environmentId: "env",
  projectId: "p",
  sessionId: "s",
  threadId: "t",
  policyRevision: 1,
  mapRevision: null,
  now: 150,
  sources: [{ ...source, admission }],
});

it.effect(
  "sends one labelled dispatch, replays without redispatching, and holds on unknown effects",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p')`;
      yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s','p','work')`;
      const sent: Array<{ text: string; commandId: string }> = [];
      let committed = true;
      const adapter = {
        dispatch: (command: { text: string; commandId: string }) =>
          Effect.sync(() => {
            if (committed) sent.push(command);
          }).pipe(Effect.andThen(committed ? Effect.void : Effect.fail("transport lost"))),
        lookupCommand: (id: string) =>
          Effect.succeed(
            sent.some((command) => command.commandId === id) ? Option.some({}) : Option.none(),
          ),
      } as unknown as Adapter.NativeAdapter["Service"];
      const snapshots = new Map<string, ReturnType<typeof snapshot>>();
      const run = (ref: string, admission: ContextSource["admission"] = "allowed") =>
        Dispatch.dispatchWithContext({
          snapshot: snapshots.get(ref) ?? snapshots.set(ref, snapshot(ref)).get(ref)!,
          current: current(admission),
          mode: "portable",
          messageId: `m-${ref}`,
          creationSource: "server",
        }).pipe(Effect.provideService(Adapter.NativeAdapter, adapter), Effect.result);

      const stale = yield* run("redacted", "redacted");
      assert.equal(stale._tag, "Failure");
      assert.equal(sent.length, 0);

      const first = yield* run("one");
      assert.equal(first._tag, "Success");
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "not a native resume");
      assert.include(sent[0]!.text, "decision: use hybrid ranking");
      assert.include(sent[0]!.text, "continue the task");
      assert.isTrue((yield* run("one"))._tag === "Success");
      assert.equal(sent.length, 1);

      committed = false;
      const unknown = yield* run("two");
      assert.equal(unknown._tag, "Success");
      if (unknown._tag === "Success") assert.equal(unknown.success.state, "NEEDS_RECONCILIATION");
      committed = true;
      const held = yield* run("three");
      assert.equal(held._tag, "Failure");
      assert.equal(sent.length, 1);
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);

it.effect("retries the same command id only while no receipt exists, within the retry budget", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p')`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s','p','work')`;
    let failures = 0;
    let commitThenFail = false;
    const attempts: Array<string> = [];
    const committed = new Set<string>();
    const adapter = {
      dispatch: (command: { commandId: string }) => {
        attempts.push(command.commandId);
        if (commitThenFail) {
          committed.add(command.commandId);
          return Effect.fail("transport lost after commit");
        }
        if (failures > 0) {
          failures -= 1;
          return Effect.fail("transport lost");
        }
        committed.add(command.commandId);
        return Effect.void;
      },
      lookupCommand: (id: string) =>
        Effect.succeed(committed.has(id) ? Option.some({}) : Option.none()),
    } as unknown as Adapter.NativeAdapter["Service"];
    const waits: Array<number> = [];
    const run = (ref: string) =>
      Dispatch.dispatchWithContext({
        snapshot: snapshot(ref),
        current: current("allowed"),
        mode: "portable",
        messageId: `m-${ref}`,
        creationSource: "server",
        sleep: (ms) => Effect.sync(() => void waits.push(ms)),
      }).pipe(Effect.provideService(Adapter.NativeAdapter, adapter));

    failures = 2;
    const recovered = yield* run("flaky");
    assert.equal(recovered.state, "ACCEPTED");
    assert.equal(attempts.length, 3);
    assert.equal(new Set(attempts).size, 1);
    assert.equal(waits.length, 2);
    assert.isAbove(waits[1]!, waits[0]!);

    // A failure that followed a native commit is not retried: the receipt proves acceptance.
    commitThenFail = true;
    attempts.length = 0;
    const accepted = yield* run("commit");
    assert.equal(accepted.state, "ACCEPTED");
    assert.equal(attempts.length, 1);
    commitThenFail = false;
    // The exhausted case runs last: an unresolved dispatch holds its session by design.
    attempts.length = 0;
    waits.length = 0;
    failures = 99;
    const exhausted = yield* run("down");
    assert.equal(exhausted.state, "NEEDS_RECONCILIATION");
    assert.equal(attempts.length, 3);
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
