import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Policy from "./AdmissionPolicy.ts";
import * as Storage from "./Storage.ts";

it.effect("admits new messages, follows edits and moves, and never re-admits revoked ones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','P','p'),('q','Q','q')`;
    yield* sql`UPDATE sh_projects SET archived_at='2026-01-01' WHERE id='q'`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('s1','p','work'),('s2','q','work')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('s1','e','t1','bound'),('s2','e','t2','bound')`;
    yield* sql`INSERT INTO sh_native_projection VALUES ('e','t1',1,'One',0),('e','t2',1,'Two',0)`;
    yield* sql`INSERT INTO sh_message_projection VALUES ('e','t1','a',1,'user','h1',0),('e','t1','b',1,'assistant','h2',0),('e','t1','tool',1,'system','h3',0),('e','t2','c',1,'user','h4',0)`;
    const state = () =>
      sql<{
        message_id: string;
        state: string;
        revision: number;
        source_hash: string;
        project_id: string;
      }>`SELECT message_id,state,revision,source_hash,project_id FROM sh_source_admissions ORDER BY message_id`;

    yield* Policy.syncAutomatic("e");
    assert.deepEqual(
      (yield* state()).map((row) => [row.message_id, row.state, row.revision]),
      [
        ["a", "allowed", 1],
        ["b", "allowed", 1],
      ],
    );

    yield* sql`UPDATE sh_message_projection SET source_sequence=2,content_hash='h1b' WHERE message_id='a'`;
    yield* Policy.syncAutomatic("e");
    const edited = (yield* state()).find((row) => row.message_id === "a")!;
    assert.deepEqual([edited.revision, edited.source_hash], [2, "h1b"]);

    yield* Policy.setThreadAdmission({ environmentId: "e", sessionId: "s1", state: "excluded" });
    assert.deepEqual(
      (yield* state()).map((row) => row.state),
      ["excluded", "excluded"],
    );
    yield* sql`UPDATE sh_message_projection SET source_sequence=3,content_hash='h1c' WHERE message_id='a'`;
    yield* Policy.syncAutomatic("e");
    assert.deepEqual(
      (yield* state()).map((row) => row.state),
      ["excluded", "excluded"],
    );

    yield* Policy.setThreadAdmission({ environmentId: "e", sessionId: "s1", state: "allowed" });
    assert.deepEqual(
      (yield* state()).map((row) => [row.state, row.source_hash]),
      [
        ["allowed", "h1c"],
        ["allowed", "h2"],
      ],
    );
    const archived = yield* Policy.setThreadAdmission({
      environmentId: "e",
      sessionId: "s2",
      state: "allowed",
    }).pipe(Effect.result);
    assert.equal(archived._tag, "Failure");
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
