// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const MAX_FRAME = 1024 * 1024;
type Operation =
  | "hello"
  | "health"
  | "embedUpsertBatch"
  | "deleteBatch"
  | "search"
  | "flush"
  | "shutdown";

export class VectorWorkerError extends Schema.TaggedError<VectorWorkerError>()(
  "VectorWorkerError",
  {
    message: Schema.String,
  },
) {}

export class VectorWorker extends Context.Service<
  VectorWorker,
  {
    readonly request: (
      operation: Exclude<Operation, "hello" | "shutdown">,
      payload: object,
    ) => Effect.Effect<unknown, VectorWorkerError>;
  }
>()("t3/semanggi/VectorWorker") {}

export interface WorkerConfig {
  readonly executable: string;
  readonly args?: ReadonlyArray<string>;
  readonly modelDir: string;
  readonly indexDir: string;
  readonly modelDigest: string;
  readonly ortLibrary?: string;
  readonly timeoutMs: number;
}

class WorkerConnection {
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private buffer = Buffer.alloc(0);
  private pending:
    | {
        readonly id: string;
        readonly operation: Operation;
        readonly resolve: (value: unknown) => void;
        readonly reject: (reason: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private dead = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly config: WorkerConfig;

  constructor(config: WorkerConfig, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) {
    this.config = config;
    const env: NodeJS.ProcessEnv = {
      PATH: environment.PATH,
      ...(platform === "win32" ? { SystemRoot: environment.SystemRoot } : {}),
      SEMANGGI_MODEL_DIR: config.modelDir,
      SEMANGGI_VECTOR_DIR: config.indexDir,
      ...(config.ortLibrary ? { ORT_DYLIB_PATH: config.ortLibrary } : {}),
    };
    this.child = NodeChildProcess.spawn(config.executable, [...(config.args ?? [])], {
      env,
      stdio: "pipe",
      windowsHide: true,
    });
    this.child.stderr.resume();
    this.closed = new Promise((resolve) => {
      this.child.once("close", () => {
        this.dead = true;
        if (this.pending) {
          clearTimeout(this.pending.timer);
          this.pending.reject(new Error("Worker stopped"));
          this.pending = undefined;
        }
        resolve();
      });
    });
    this.child.on("error", () => this.abort());
    this.child.stdin.on("error", () => this.abort());
    this.child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
    this.child.stdout.on("error", () => this.abort());
  }

  private abort() {
    if (!this.dead) {
      this.dead = true;
      this.child.kill("SIGKILL");
    }
  }

  private consume(chunk: Buffer) {
    if (this.dead) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const end = this.buffer.indexOf(10);
      if (end < 0) {
        if (this.buffer.length > MAX_FRAME) this.abort();
        return;
      }
      if (end > MAX_FRAME) {
        this.abort();
        return;
      }
      const line = this.buffer.subarray(0, end);
      this.buffer = this.buffer.subarray(end + 1);
      let decoded: unknown;
      try {
        decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
      } catch {
        this.abort();
        return;
      }
      const active = this.pending;
      if (
        !active ||
        typeof decoded !== "object" ||
        decoded === null ||
        !("requestId" in decoded) ||
        !("operation" in decoded) ||
        !("protocolVersion" in decoded) ||
        !("ok" in decoded) ||
        decoded.requestId !== active.id ||
        decoded.operation !== active.operation ||
        decoded.protocolVersion !== 1 ||
        typeof decoded.ok !== "boolean"
      ) {
        this.abort();
        return;
      }
      if ((decoded.ok && !("result" in decoded)) || (!decoded.ok && !("error" in decoded))) {
        this.abort();
        return;
      }
      clearTimeout(active.timer);
      this.pending = undefined;
      if (decoded.ok && "result" in decoded) active.resolve(decoded.result);
      else active.reject(new Error("Worker rejected operation"));
    }
  }

  private async invoke(operation: Operation, payload: object): Promise<unknown> {
    if (this.dead) {
      await this.closed;
      throw new Error("Worker unavailable");
    }
    const id = NodeCrypto.randomUUID();
    const frame = Buffer.from(
      JSON.stringify({ protocolVersion: 1, requestId: id, operation, payload }),
    );
    if (frame.length > MAX_FRAME) throw new Error("Worker frame too large");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.abort(), this.config.timeoutMs);
      this.pending = { id, operation, resolve, reject, timer };
      this.child.stdin.write(Buffer.concat([frame, Buffer.from("\n")]));
    });
  }

  request(operation: Operation, payload: object): Promise<unknown> {
    const result = this.queue.then(() => this.invoke(operation, payload));
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async start() {
    const result = await this.request("hello", {});
    if (
      typeof result !== "object" ||
      result === null ||
      !("modelDigest" in result) ||
      !("dimensions" in result) ||
      !("modelStatus" in result) ||
      !("operations" in result) ||
      result.modelDigest !== this.config.modelDigest ||
      result.dimensions !== 384 ||
      result.modelStatus !== "ready" ||
      !Array.isArray(result.operations) ||
      !["embedUpsertBatch", "deleteBatch", "search", "flush", "shutdown"].every((op) =>
        (result.operations as ReadonlyArray<unknown>).includes(op),
      )
    )
      throw new Error("Worker handshake rejected");
  }

  async close() {
    if (!this.dead) {
      try {
        await this.request("shutdown", {});
      } catch {
        /* The child is killed below. */
      }
    }
    this.abort();
    await this.closed;
  }
}

class WorkerSupervisor {
  private current: Promise<WorkerConnection> | undefined;
  private stopped = false;
  private readonly config: WorkerConfig;
  private readonly platform: NodeJS.Platform;
  private readonly environment: NodeJS.ProcessEnv;
  constructor(config: WorkerConfig, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) {
    this.config = config;
    this.platform = platform;
    this.environment = environment;
  }

  private connection(): Promise<WorkerConnection> {
    if (this.stopped) return Promise.reject(new Error("Worker stopped"));
    if (!this.current) {
      const created = (async () => {
        const worker = new WorkerConnection(this.config, this.platform, this.environment);
        try {
          await worker.start();
          return worker;
        } catch {
          await worker.close();
          throw new Error("Worker unavailable");
        }
      })();
      this.current = created;
      void created.catch(() => {
        if (this.current === created) this.current = undefined;
      });
    }
    return this.current;
  }

  async request(operation: Operation, payload: object): Promise<unknown> {
    const pending = this.connection();
    const worker = await pending;
    try {
      return await worker.request(operation, payload);
    } catch {
      await worker.close();
      if (this.current === pending) this.current = undefined;
      throw new Error("Worker request failed");
    }
  }

  async close() {
    this.stopped = true;
    const pending = this.current;
    if (pending) {
      const worker = await pending.catch(() => undefined);
      if (worker) await worker.close();
    }
  }
}

export const layer = (config: WorkerConfig) =>
  Layer.effect(
    VectorWorker,
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const environment = yield* HostProcess.Environment;
      if (
        !Number.isSafeInteger(config.timeoutMs) ||
        config.timeoutMs < 1 ||
        !config.modelDigest ||
        !config.modelDir ||
        !config.indexDir ||
        !config.executable
      ) {
        return yield* new VectorWorkerError({ message: "Invalid vector worker configuration." });
      }
      const supervisor = yield* Effect.acquireRelease(
        Effect.sync(() => new WorkerSupervisor(config, platform, environment)),
        (worker) => Effect.promise(() => worker.close()),
      );
      return VectorWorker.of({
        request: Effect.fn("semanggi.vectorWorker.request")((operation, payload) =>
          Effect.tryPromise({
            try: () => supervisor.request(operation, payload),
            catch: () => new VectorWorkerError({ message: "Vector worker request failed." }),
          }),
        ),
      });
    }),
  );
