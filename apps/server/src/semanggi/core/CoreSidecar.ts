// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
// Lifecycle owner for the semanggi-core headless process (PF-01 sidecar lifecycle).
// Secrets: the bearer token lives in a 0600 file inside a 0700 runtime dir, never in argv/env.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CoreClient } from "./CoreClient.ts";

export interface CoreSidecarConfig {
  readonly binary: string;
  /** Durable journal directory (idempotency ledger/jobs). Required: no silent in-memory mode. */
  readonly stateDir: string;
  /** Path to an externally provisioned 0600 journal key; never the key itself. */
  readonly journalKeyFile: string;
  readonly workerDir?: string;
  readonly trustKeyFile?: string;
  /** ed25519 integrity check of the binary before it is ever executed. Omit only in throwaway dev runs. */
  readonly signature?: { readonly publicKeyHex: string; readonly signatureFile: string };
  readonly allowUnsignedDev?: boolean;
  readonly startTimeoutMs?: number;
  readonly maxRestarts?: number;
}

// A process killed by a signal has exitCode === null but signalCode set.
const isAlive = (c: NodeChildProcess.ChildProcess): boolean =>
  c.exitCode === null && c.signalCode === null;

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Throws unless `binary` matches the detached ed25519 signature (read once, then executed from the same bytes' path). */
function verifyCoreBinary(binary: string, publicKeyHex: string, signatureFile: string): void {
  const key = NodeCrypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex.trim(), "hex")]),
    format: "der",
    type: "spki",
  });
  const sig = Buffer.from(NodeFS.readFileSync(signatureFile, "utf8").trim(), "hex");
  if (!NodeCrypto.verify(null, NodeFS.readFileSync(binary), key, sig)) {
    throw new Error("semanggi-core binary signature verification failed");
  }
}

export type CoreSidecarStatus = "stopped" | "running" | "exited" | "failed";

export class CoreSidecar {
  private child: NodeChildProcess.ChildProcess | undefined;
  private client: CoreClient | undefined;
  private runtimeDir: string | undefined;
  private restarts = 0;
  private state: CoreSidecarStatus = "stopped";
  private starting: Promise<CoreClient> | undefined;
  private exitWaiters: Array<() => void> = [];

  private readonly config: CoreSidecarConfig;

  constructor(config: CoreSidecarConfig) {
    this.config = config;
  }

  get status(): CoreSidecarStatus {
    return this.state;
  }
  get restartCount(): number {
    return this.restarts;
  }

  /** Returns a live client, starting (or restarting within the bounded budget) as needed. */
  ensure(): Promise<CoreClient> {
    if (this.client && !this.client.closed && this.state === "running") {
      return Promise.resolve(this.client);
    }
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<CoreClient> {
    const max = this.config.maxRestarts ?? 3;
    if (this.state === "exited") {
      if (this.restarts >= max) {
        this.state = "failed";
        throw new Error(`semanggi-core exceeded restart budget (${max})`);
      }
      this.restarts += 1;
    }
    if (!this.config.signature && !this.config.allowUnsignedDev) {
      throw new Error("semanggi-core requires a verified signature");
    }
    if (this.config.signature) {
      // fail closed before any process exists
      verifyCoreBinary(
        this.config.binary,
        this.config.signature.publicKeyHex,
        this.config.signature.signatureFile,
      );
    }
    this.cleanupRuntime();
    const tmp = NodeOS.tmpdir();
    // Keep the pathname within macOS's shorter Unix-domain socket limit on all Unix hosts.
    const socketLimit = 103;
    const predictedSocket = NodePath.join(tmp, "semanggi-core-XXXXXX", "core.sock");
    const socketBase = Buffer.byteLength(predictedSocket) <= socketLimit ? tmp : "/tmp";
    const dir = NodeFS.mkdtempSync(NodePath.join(socketBase, "semanggi-core-"));
    NodeFS.chmodSync(dir, 0o700);
    this.runtimeDir = dir;
    const socket = NodePath.join(dir, "core.sock");
    const tokenFile = NodePath.join(dir, "token");
    const token = NodeCrypto.randomBytes(32).toString("hex");
    NodeFS.writeFileSync(tokenFile, token, { mode: 0o600 });
    NodeFS.mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 });

    const args = [
      "--socket",
      socket,
      "--token-file",
      tokenFile,
      "--state-dir",
      this.config.stateDir,
      "--journal-key-file",
      this.config.journalKeyFile,
    ];
    if (this.config.workerDir && this.config.trustKeyFile) {
      args.push("--worker-dir", this.config.workerDir, "--trust-key", this.config.trustKeyFile);
    }
    // env is deliberately empty: the core must not inherit ambient secrets.
    const child = NodeChildProcess.spawn(this.config.binary, args, {
      env: {},
      stdio: ["ignore", "ignore", "ignore"],
    });
    this.child = child;
    let spawnError: Error | undefined;
    // Without a listener a failed spawn (ENOENT/EACCES) is an uncaught exception that would take the server down.
    child.once("error", (e) => {
      spawnError = e;
    });
    child.once("exit", () => {
      if (this.child === child && this.state !== "stopped") this.state = "exited";
      const waiters = this.exitWaiters;
      this.exitWaiters = [];
      for (const w of waiters) w();
    });
    const deadline = Date.now() + (this.config.startTimeoutMs ?? 10_000);
    while (!NodeFS.existsSync(socket)) {
      if (spawnError !== undefined || !isAlive(child) || Date.now() > deadline) {
        this.state = "failed";
        this.kill();
        throw new Error(
          spawnError
            ? `semanggi-core failed to spawn: ${spawnError.message}`
            : "semanggi-core did not become ready",
        );
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    try {
      const { client } = await CoreClient.connect(socket, token);
      this.client = client;
      this.state = "running";
      return client;
    } catch (error) {
      this.state = "failed";
      this.kill();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.state = "stopped";
    this.client?.close();
    this.client = undefined;
    const child = this.child;
    this.kill();
    if (child && isAlive(child)) {
      await new Promise<void>((r) => child.once("exit", () => r()));
    }
    this.cleanupRuntime();
  }

  /** Resolves once the current child has exited (immediately if it already has). */
  whenExited(): Promise<void> {
    const child = this.child;
    if (child === undefined || !isAlive(child)) return Promise.resolve();
    return new Promise<void>((resolve) => this.exitWaiters.push(resolve));
  }

  get runtimePath(): string | undefined {
    return this.runtimeDir;
  }

  private kill(): void {
    const child = this.child;
    if (child && isAlive(child)) child.kill("SIGKILL");
    this.child = undefined;
  }

  private cleanupRuntime(): void {
    if (this.runtimeDir) NodeFS.rmSync(this.runtimeDir, { recursive: true, force: true });
    this.runtimeDir = undefined;
  }
}
