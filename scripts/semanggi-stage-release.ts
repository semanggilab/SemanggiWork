// @effect-diagnostics nodeBuiltinImport:off
// Stages the Semanggi vector worker and its release manifest where the desktop build picks them up
// (apps/desktop/prod-resources/semanggi -> <resources>/semanggi). Run after building the worker for the target.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CURRENT_DOMAIN_SCHEMA_VERSION,
  SEMANGGI_IDENTITY,
  verifyBundle,
  type ReleaseManifest,
} from "../packages/shared/src/semanggiUpdate.ts";

export const SEMANGGI_RESOURCE_DIR = "apps/desktop/prod-resources/semanggi";

const sha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

export type StageInput = {
  readonly workerPath: string;
  readonly modelManifestPath: string;
  readonly outDir: string;
  readonly semanggiVersion: string;
  readonly t3Tag: string;
  readonly t3Commit: string;
  readonly productCommit: string;
  readonly artifactPath?: string;
  readonly signing?: "signed" | "unsigned";
  readonly target?: { readonly os: string; readonly arch: string };
};

export const stageSemanggiRelease = (input: StageInput): ReleaseManifest => {
  if (!NodeFS.existsSync(input.workerPath))
    throw new Error(`Worker binary not found: ${input.workerPath}`);
  NodeFS.rmSync(input.outDir, { recursive: true, force: true });
  NodeFS.mkdirSync(input.outDir, { recursive: true });
  const workerName = NodePath.basename(input.workerPath);
  const stagedWorker = NodePath.join(input.outDir, workerName);
  NodeFS.copyFileSync(input.workerPath, stagedWorker);
  NodeFS.chmodSync(stagedWorker, 0o755);
  NodeFS.copyFileSync(input.modelManifestPath, NodePath.join(input.outDir, "model-manifest.json"));
  const manifest: ReleaseManifest = {
    semanggiVersion: input.semanggiVersion,
    t3Tag: input.t3Tag,
    t3Commit: input.t3Commit,
    productCommit: input.productCommit,
    domainSchemaVersion: CURRENT_DOMAIN_SCHEMA_VERSION,
    workerProtocol: 1,
    modelDigest: sha256(input.modelManifestPath),
    // oxlint-disable-next-line t3code/no-global-process-runtime -- staging labels the host it runs on; CLI script, not Effect code.
    target: input.target ?? { os: NodeOS.platform(), arch: NodeOS.arch() },
    artifactSha256: input.artifactPath ? sha256(input.artifactPath) : "",
    workerSha256: sha256(stagedWorker),
    // Never claims more than was verified: signing is a release-environment step this script cannot perform.
    signing: input.signing ?? "unsigned",
    feedUrl: `https://${SEMANGGI_IDENTITY.updateFeedHost}/feed`,
  };
  NodeFS.writeFileSync(
    NodePath.join(input.outDir, "semanggi-release.json"),
    JSON.stringify(manifest, null, 2),
  );
  const check = verifyBundle(
    { artifactPath: input.artifactPath ?? stagedWorker, workerPath: stagedWorker },
    input.artifactPath ? manifest : { ...manifest, artifactSha256: manifest.workerSha256 },
  );
  if (!check.ok) throw new Error(`Staged bundle failed verification: ${check.reason}`);
  return manifest;
};

const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();

if (import.meta.main) {
  const arg = (name: string, fallback?: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : fallback;
  };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- host executable suffix for the CLI default.
  const exe = NodeOS.platform() === "win32" ? ".exe" : "";
  const manifest = stageSemanggiRelease({
    workerPath: arg(
      "worker",
      `native/semanggi-vector-worker/target/release/semanggi-vector-worker${exe}`,
    )!,
    modelManifestPath: "native/semanggi-vector-worker/model-manifest.json",
    outDir: arg("out", SEMANGGI_RESOURCE_DIR)!,
    semanggiVersion: arg("version", "0.1.0")!,
    t3Tag: git("describe", "--tags", "--abbrev=0"),
    t3Commit: git("rev-parse", "HEAD"),
    productCommit: git("rev-parse", "HEAD"),
    ...(arg("artifact") ? { artifactPath: arg("artifact")! } : {}),
    ...(arg("signing") === "signed" ? { signing: "signed" as const } : {}),
  });
  console.log(JSON.stringify(manifest, null, 2));
}
