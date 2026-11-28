// @effect-diagnostics anyUnknownInErrorContext:off
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Worker from "./VectorWorker.ts";

const fixture = `
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line', line => {
  const request=JSON.parse(line);
  const result=request.operation==='hello'
    ? {modelDigest:'digest',dimensions:384,modelStatus:'ready',operations:['embedUpsertBatch','deleteBatch','search','flush','shutdown']}
    : {operation:request.operation,secretPresent:Boolean(process.env.SEMANGGI_TEST_SECRET)};
  const requestId=request.operation==='search'?'wrong':request.requestId;
  process.stdout.write(JSON.stringify({protocolVersion:1,requestId,operation:request.operation,ok:true,result})+'\\n');
  if(request.operation==='shutdown') process.exit(0);
});`;

it.live(
  "serializes requests, strips credentials, and kills a worker with an invalid response",
  () =>
    Effect.gen(function* () {
      const worker = yield* Worker.VectorWorker;
      const results = yield* Effect.all(
        [worker.request("health", {}), worker.request("flush", { generation: "g" })],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results, [
        { operation: "health", secretPresent: false },
        { operation: "flush", secretPresent: false },
      ]);
      assert.isDefined(yield* Effect.flip(worker.request("search", { query: "x" })));
      // The invalid response killed the worker; the supervisor starts a fresh, handshaken one.
      assert.deepEqual(yield* worker.request("health", {}), {
        operation: "health",
        secretPresent: false,
      });
    }).pipe(
      Effect.provide(
        Worker.layer({
          executable: HostProcess.ExecutablePath.defaultValue(),
          args: ["-e", fixture],
          modelDir: "model",
          indexDir: "index",
          modelDigest: "digest",
          timeoutMs: 5000,
        }),
      ),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/usr/bin:/bin",
        SEMANGGI_TEST_SECRET: "must-not-cross",
      }),
    ),
);

it.live("rejects a mismatched model during the handshake", () =>
  Effect.gen(function* () {
    const worker = yield* Worker.VectorWorker;
    return yield* worker.request("health", {});
  }).pipe(
    Effect.provide(
      Worker.layer({
        executable: HostProcess.ExecutablePath.defaultValue(),
        args: ["-e", fixture],
        modelDir: "model",
        indexDir: "index",
        modelDigest: "wrong",
        timeoutMs: 5000,
      }),
    ),
    Effect.flip,
    Effect.map((error) => assert.equal(error._tag, "VectorWorkerError")),
  ),
);
