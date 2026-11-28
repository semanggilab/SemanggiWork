import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Adapter from "./NativeAdapter.ts";
import * as Resolver from "./SessionResolver.ts";
import * as Storage from "./Storage.ts";

it.effect("resolves only within scope and keeps duplicate titles ambiguous", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','Project','project'),('other','Other','other')`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('a','p','work'),('b','p','code'),('c','other','work')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('a','env','ta','bound'),('b','env','tb','bound'),('c','env','tc','bound')`;
    yield* sql`INSERT INTO sh_native_projection(environment_id,thread_id,source_sequence,title,deleted) VALUES ('env','ta',1,'Same',0),('env','tb',1,'Same',0),('env','tc',1,'Other',0)`;
    const scope = { environmentId: "env", projectId: "p" };
    const ambiguous = yield* Resolver.resolve({ ...scope, query: "Same" });
    assert.equal(ambiguous.state, "AMBIGUOUS");
    if (ambiguous.state === "AMBIGUOUS")
      assert.deepEqual(
        ambiguous.matches.map((m) => m.sessionId),
        ["a", "b"],
      );
    const explicit = yield* Resolver.resolve({ ...scope, sessionId: "a" });
    assert.equal(explicit.state, "RESOLVED");
    if (explicit.state === "RESOLVED") assert.equal(explicit.match.threadId, "ta");
    assert.isDefined(yield* Effect.flip(Resolver.resolve({ ...scope, sessionId: "c" })));
    assert.isDefined(
      yield* Effect.flip(Resolver.resolve({ ...scope, sessionId: "a", threadId: "tb" })),
    );
    assert.equal((yield* Resolver.resolve({ ...scope, activeThreadId: "tc" })).state, "NOT_FOUND");
    yield* sql`UPDATE sh_native_projection SET deleted=1 WHERE thread_id='ta'`;
    assert.isDefined(yield* Effect.flip(Resolver.resolve({ ...scope, threadId: "ta" })));
  }).pipe(
    Effect.provideService(Adapter.NativeAdapter, {
      readThread: (id: string) =>
        Effect.succeed({
          projection: { thread: { id, title: id === "tc" ? "Other" : "Same", deletedAt: null } },
        }),
    } as unknown as Adapter.NativeAdapter["Service"]),
    Effect.provide(Storage.layerFromPath(":memory:")),
  ),
);

it.effect("revalidates native title and membership after reading a thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO sh_projects(id,name,normalized_name) VALUES ('p','Project','project'),('other','Other','other')`;
    yield* sql`INSERT INTO sh_sessions(id,project_id,mode) VALUES ('a','p','work')`;
    yield* sql`INSERT INTO sh_thread_bindings(session_id,environment_id,t3_thread_id,binding_state) VALUES ('a','env','ta','bound')`;
    yield* sql`INSERT INTO sh_native_projection(environment_id,thread_id,source_sequence,title,deleted) VALUES ('env','ta',1,'Old title',0)`;
    const adapter = {
      readThread: () =>
        Effect.gen(function* () {
          yield* sql`UPDATE sh_sessions SET project_id='other' WHERE id='a'`;
          return { projection: { thread: { id: "ta", title: "New title", deletedAt: null } } };
        }),
    } as unknown as Adapter.NativeAdapter["Service"];
    assert.isDefined(
      yield* Effect.flip(
        Resolver.resolve({ environmentId: "env", projectId: "p", sessionId: "a" }).pipe(
          Effect.provideService(Adapter.NativeAdapter, adapter),
        ),
      ),
    );
  }).pipe(Effect.provide(Storage.layerFromPath(":memory:"))),
);
