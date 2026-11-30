// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
// Adapter for the Rust semanggi-core headless protocol (PF-01). Types come from the generated
// contract; this file never imports Rust sources and does not depend on Electron.
import * as NodeNet from "node:net";
import {
  CORE_MAX_FRAME_BYTES,
  CORE_PROTOCOL_VERSIONS,
  type CoreErrorCode,
  type CoreMethod,
} from "./CoreContract.generated.ts";

export class CoreProtocolError extends Error {
  readonly code: CoreErrorCode | "transport" | "timeout";
  constructor(code: CoreProtocolError["code"], message: string) {
    super(message);
    this.name = "CoreProtocolError";
    this.code = code;
  }
}

interface Pending {
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: CoreProtocolError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CoreClient {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private closedReason: string | undefined;

  private readonly socket: NodeNet.Socket;
  private readonly timeoutMs: number;

  private constructor(socket: NodeNet.Socket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("close", () => this.fail("connection closed"));
    socket.on("error", (e) => this.fail(`socket error: ${e.message}`));
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  /** Connect over UDS and complete the authenticated, version-negotiated handshake. */
  static async connect(
    socketPath: string,
    token: string,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<{
    readonly client: CoreClient;
    readonly hello: { version: number; core: string; capabilities: ReadonlyArray<string> };
  }> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const socket = await new Promise<NodeNet.Socket>((resolve, reject) => {
      const s = NodeNet.createConnection(socketPath);
      s.once("connect", () => resolve(s));
      s.once("error", (e) => reject(new CoreProtocolError("transport", e.message)));
    });
    const client = new CoreClient(socket, timeoutMs);
    try {
      const hello = (await client.request("hello", {
        versions: CORE_PROTOCOL_VERSIONS,
        token,
      })) as { version: number; core: string; capabilities: ReadonlyArray<string> };
      return { client, hello };
    } catch (error) {
      client.close();
      throw error;
    }
  }

  request(method: CoreMethod, params: object = {}): Promise<unknown> {
    if (this.closedReason !== undefined) {
      return Promise.reject(new CoreProtocolError("transport", this.closedReason));
    }
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CoreProtocolError("timeout", `${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
        if (err) this.fail(`write failed: ${err.message}`);
      });
    });
  }

  close(): void {
    this.socket.destroy();
    this.fail("closed by client");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > CORE_MAX_FRAME_BYTES * 2) {
      this.fail("response frame too large");
      this.socket.destroy();
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      let msg: { id?: string; result?: unknown; error?: { code: string; message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        this.fail("malformed response");
        this.socket.destroy();
        return;
      }
      const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
      if (p === undefined) continue;
      this.pending.delete(msg.id as string);
      clearTimeout(p.timer);
      if (msg.error)
        p.reject(new CoreProtocolError(msg.error.code as CoreErrorCode, msg.error.message));
      else p.resolve(msg.result);
    }
  }

  private fail(reason: string): void {
    this.closedReason ??= reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CoreProtocolError("transport", reason));
      this.pending.delete(id);
    }
  }
}
