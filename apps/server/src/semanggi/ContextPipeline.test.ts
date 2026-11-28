// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Pipeline from "./ContextPipeline.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as Admission from "./SourceAdmission.ts";
import * as Storage from "./Storage.ts";

it.effect(
  "builds a snapshot from another Session in the same Project and refuses other Projects",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p'),('q','Q','q')`;
      yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('target','p','work'),('source','p','work'),('foreign','q','work')`;
      yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('target','e','tt','bound'),('source','e','ts','bound'),('foreign','e','tf','bound')`;
      yield* sql`INSERT INTO sh_native_projection VALUES ('e','tt',1,'Target',0),('e','ts',1,'Source',0),('e','tf',1,'Foreign',0)`;
      const hash = NodeCrypto.createHash("sha256").update("h").digest("hex");
      yield* sql`INSERT INTO sh_message_projection VALUES ('e','ts','m1',1,'user',${hash},0),('e','tf','mf',1,'user',${hash},0)`;
      yield* Admission.setAdmission({
        environmentId: "e",
        projectId: "p",
        threadId: "ts",
        messageId: "m1",
        state: "allowed",
        expectedRevision: null,
      });
      yield* Admission.setAdmission({
        environmentId: "e",
        projectId: "q",
        threadId: "tf",
        messageId: "mf",
        state: "allowed",
        expectedRevision: null,
      });
      const sent: Array<{ text: string; commandId: string }> = [];
      const adapter = {
        readThread: (id: string) =>
          Effect.succeed({
            snapshotSequence: 1,
            projection: {
              thread: {
                id,
                title: id === "tt" ? "Target" : id === "ts" ? "Source" : "Foreign",
                deletedAt: null,
              },
              messages: [{ id: id === "tf" ? "mf" : "m1", text: "we chose option B" }],
            },
          }),
        dispatch: (command: { text: string; commandId: string }) =>
          Effect.sync(() => void sent.push(command)),
        lookupCommand: (id: string) =>
          Effect.succeed(sent.some((c) => c.commandId === id) ? Option.some({}) : Option.none()),
      } as unknown as Adapter.NativeAdapter["Service"];
      const run = (sourceSessionId: string, messageId: string) =>
        Pipeline.sendWithContext({
          environmentId: "e",
          projectId: "p",
          targetSessionId: "target",
          sourceSessionId,
          request: "go on",
          messageId,
          mode: "portable",
          creationSource: "server",
        }).pipe(Effect.provideService(Adapter.NativeAdapter, adapter), Effect.result);
      const ok = yield* run("source", "msg-1");
      assert.equal(ok._tag, "Success");
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "we chose option B");
      const foreign = yield* run("foreign", "msg-2");
      assert.equal(foreign._tag, "Failure");
      assert.equal(sent.length, 1);
    }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
