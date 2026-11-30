// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
// Conformance + lifecycle tests against the REAL semanggi-core binary (no mocks).
// Build first:  (cd ../semanggi-hub-core && cargo build -p semanggi-core)
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CoreClient, CoreProtocolError } from "./CoreClient.ts";
import {
  CORE_CAPABILITIES,
  CORE_METHODS,
  CORE_PROTOCOL_VERSIONS,
} from "./CoreContract.generated.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { CoreSidecar } from "./CoreSidecar.ts";

const BIN =
  process.env.SEMANGGI_CORE_BIN ??
  NodePath.resolve(
    __dirname,
    "../../../../../../semanggi-hub-core/target/debug/semanggi-core-headless",
  );
const available = NodeFS.existsSync(BIN);

const untilState = async (client: CoreClient, jobId: string, state: string): Promise<void> => {
  for (let i = 0; i < 2000; i++) {
    const r = (await client.request("job.status", { job_id: jobId })) as { state: string };
    if (r.state === state) return;
  }
  throw new Error(`job ${jobId} never reached ${state}`);
};

describe.skipIf(!available)("semanggi-core sidecar adapter (real binary)", () => {
  const sidecars: CoreSidecar[] = [];
  const tempDirs: string[] = [];
  const mk = (extra: Partial<ConstructorParameters<typeof CoreSidecar>[0]> = {}) => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-core-state-"));
    tempDirs.push(state);
    const journalKeyFile = NodePath.join(state, "test-journal.key");
    NodeFS.writeFileSync(journalKeyFile, NodeCrypto.randomBytes(32).toString("hex"), {
      mode: 0o600,
    });
    const s = new CoreSidecar({
      binary: BIN,
      stateDir: state,
      journalKeyFile,
      allowUnsignedDev: true,
      ...extra,
    });
    sidecars.push(s);
    return { s, state };
  };
  afterEach(async () => {
    await Promise.all(sidecars.splice(0).map((s) => s.stop()));
    for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("handshakes and advertises exactly the generated contract capabilities", async () => {
    const { s } = mk();
    const client = await s.ensure();
    const caps = (await client.request("capabilities")) as { capabilities: string[] };
    expect(caps.capabilities).toEqual([...CORE_CAPABILITIES]);
    expect(CORE_PROTOCOL_VERSIONS).toContain(1);
    expect(s.status).toBe("running");
  });

  it("refuses an unsigned binary unless development mode is explicit", async () => {
    const { s } = mk({ allowUnsignedDev: false });
    await expect(s.ensure()).rejects.toThrow(/requires a verified signature/);
    expect(s.runtimePath).toBeUndefined();
  });

  it("every generated method is known to the core (no drift)", async () => {
    const { s } = mk();
    const client = await s.ensure();
    for (const m of CORE_METHODS) {
      if (m === "hello") continue;
      try {
        await client.request(m, {});
      } catch (e) {
        expect((e as CoreProtocolError).code, `${m} must not be unknown_method`).not.toBe(
          "unknown_method",
        );
      }
    }
    await expect(client.request("bogus" as never)).rejects.toMatchObject({
      code: "unknown_method",
    });
  });

  it("keeps the token in a 0600 file inside a 0700 dir and cleans up on stop", async () => {
    const { s } = mk();
    await s.ensure();
    const dir = s.runtimePath!;
    expect(NodeFS.statSync(dir).mode & 0o777).toBe(0o700);
    expect(NodeFS.statSync(NodePath.join(dir, "token")).mode & 0o777).toBe(0o600);
    expect(NodeFS.statSync(NodePath.join(dir, "core.sock")).mode & 0o777).toBe(0o600);
    await s.stop();
    expect(NodeFS.existsSync(dir)).toBe(false);
    expect(s.status).toBe("stopped");
  });

  it("rejects a wrong token", async () => {
    const { s } = mk();
    await s.ensure();
    await expect(
      CoreClient.connect(NodePath.join(s.runtimePath!, "core.sock"), "wrong-token-wrong-token"),
    ).rejects.toMatchObject({ code: "unauthenticated" });
  });

  it("encrypts durable job payloads instead of writing the canary in plaintext", async () => {
    const { s, state } = mk();
    const client = await s.ensure();
    const job = (await client.request("job.submit", {
      idempotency_key: "encrypted-journal-test",
      kind: "echo",
      payload: { message: "SEMANGGI_PRIVATE_JOURNAL_CANARY_1946" },
    })) as { job_id: string };
    await untilState(client, job.job_id, "succeeded");
    const journal = NodeFS.readFileSync(NodePath.join(state, "journal.ndjson"), "utf8");
    expect(journal).not.toContain("SEMANGGI_PRIVATE_JOURNAL_CANARY_1946");
    expect(
      journal
        .trim()
        .split("\n")
        .every((line) => typeof JSON.parse(line).enc === "string"),
    ).toBe(true);
  });

  it("refuses to open an existing plaintext journal as encrypted state", async () => {
    const { s, state } = mk();
    NodeFS.writeFileSync(NodePath.join(state, "journal.ndjson"), '{"t":"job","key":"legacy"}\n');
    await expect(s.ensure()).rejects.toThrow();
    expect(s.status).toBe("failed");
    expect(NodeFS.readFileSync(NodePath.join(state, "journal.ndjson"), "utf8")).toContain("legacy");
  });

  it("starts when TMPDIR is too long for a Unix socket", async () => {
    const old = process.env.TMPDIR;
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-longtmp-"));
    const longDir = NodePath.join(root, "x".repeat(100));
    NodeFS.mkdirSync(longDir);
    try {
      process.env.TMPDIR = longDir;
      const { s } = mk();
      const client = await s.ensure();
      expect(await client.request("capabilities")).toHaveProperty("capabilities");
      expect(Buffer.byteLength(NodePath.join(s.runtimePath!, "core.sock"))).toBeLessThan(104);
      expect(NodeFS.statSync(s.runtimePath!).mode & 0o777).toBe(0o700);
      expect(NodeFS.statSync(NodePath.join(s.runtimePath!, "token")).mode & 0o777).toBe(0o600);
      await s.stop();
    } finally {
      if (old === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = old;
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("idempotent submit survives a crash and restart; in-flight job becomes unknown, never re-run", async () => {
    const { s } = mk();
    const c1 = await s.ensure();
    const done = (await c1.request("job.submit", {
      idempotency_key: "a",
      kind: "echo",
      payload: {},
    })) as { job_id: string };
    const slow = (await c1.request("job.submit", {
      idempotency_key: "b",
      kind: "sleep",
      payload: { ms: 30000 },
    })) as { job_id: string };
    await untilState(c1, slow.job_id, "running");
    // simulate crash
    const exited = s.whenExited();
    (s as unknown as { child: { kill: (sig: string) => void } }).child.kill("SIGKILL");
    await exited;
    expect(s.status).toBe("exited");
    await expect(c1.request("job.status", { job_id: done.job_id })).rejects.toMatchObject({
      code: "transport",
    });
    const c2 = await s.ensure();
    expect(s.restartCount).toBe(1);
    expect(await c2.request("job.status", { job_id: done.job_id })).toMatchObject({
      state: "succeeded",
    });
    expect(await c2.request("job.status", { job_id: slow.job_id })).toMatchObject({
      state: "unknown",
    });
    expect(
      await c2.request("job.submit", {
        idempotency_key: "b",
        kind: "sleep",
        payload: { ms: 30000 },
      }),
    ).toMatchObject({
      job_id: slow.job_id,
      deduplicated: true,
    });
  });

  it("stops restarting after the bounded budget", async () => {
    const { s } = mk({ maxRestarts: 1 });
    await s.ensure();
    for (let i = 0; i < 2; i++) {
      const exited = s.whenExited();
      (s as unknown as { child: { kill: (sig: string) => void } }).child.kill("SIGKILL");
      await exited;
      if (i === 0) await s.ensure();
    }
    await expect(s.ensure()).rejects.toThrow(/restart budget/);
    expect(s.status).toBe("failed");
  });

  it("does not leak ambient secrets to the core process", async () => {
    const previous = process.env.SEMANGGI_TEST_AMBIENT;
    process.env.SEMANGGI_TEST_AMBIENT = "leak-me";
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-env-"));
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const wrapper = NodePath.join(dir, "wrapper");
    const capture = NodePath.join(dir, "environment");
    NodeFS.writeFileSync(
      wrapper,
      `#!/bin/sh\n/usr/bin/env > ${quote(capture)}\nexec ${quote(BIN)} "$@"\n`,
      { mode: 0o700 },
    );
    try {
      expect(NodeChildProcess.execFileSync("/usr/bin/env", { encoding: "utf8" })).toContain(
        "SEMANGGI_TEST_AMBIENT=leak-me",
      );
      const { s } = mk({ binary: wrapper });
      await s.ensure();
      expect(NodeFS.readFileSync(capture, "utf8")).not.toContain("SEMANGGI_TEST_AMBIENT=");
      await s.stop();
    } finally {
      if (previous === undefined) delete process.env.SEMANGGI_TEST_AMBIENT;
      else process.env.SEMANGGI_TEST_AMBIENT = previous;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("signed binary", () => {
    const SIGN = NodePath.join(NodePath.dirname(BIN), "semanggi-sign");
    const prep = () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-sig-"));
      tempDirs.push(dir);
      const run = (...a: string[]) => NodeChildProcess.execFileSync(SIGN, a);
      run("keygen", `${dir}/priv`, `${dir}/pub`);
      NodeFS.copyFileSync(BIN, `${dir}/core`);
      NodeFS.chmodSync(`${dir}/core`, 0o755);
      run("sign", `${dir}/priv`, `${dir}/core`, `${dir}/core.sig`);
      return { dir, pub: NodeFS.readFileSync(`${dir}/pub`, "utf8"), sig: `${dir}/core.sig` };
    };

    it.skipIf(!NodeFS.existsSync(NodePath.join(NodePath.dirname(BIN), "semanggi-sign")))(
      "starts a correctly signed binary; refuses tampered binary or wrong key without spawning",
      async () => {
        const { dir, pub, sig } = prep();
        const ok = mk({
          binary: `${dir}/core`,
          allowUnsignedDev: false,
          signature: { publicKeyHex: pub, signatureFile: sig },
        }).s;
        await ok.ensure();
        expect(ok.status).toBe("running");
        await ok.stop(); // cannot modify an executing binary (ETXTBSY)

        NodeFS.appendFileSync(`${dir}/core`, "x"); // tamper after signing
        const bad = mk({
          binary: `${dir}/core`,
          signature: { publicKeyHex: pub, signatureFile: sig },
        }).s;
        await expect(bad.ensure()).rejects.toThrow(/signature verification failed/);
        expect(bad.runtimePath).toBeUndefined(); // never reached spawn/runtime dir

        const other = prep();
        const wrongKey = mk({
          binary: BIN,
          signature: { publicKeyHex: other.pub, signatureFile: sig },
        }).s;
        await expect(wrongKey.ensure()).rejects.toThrow(/signature verification failed/);
      },
    );
  });
});
