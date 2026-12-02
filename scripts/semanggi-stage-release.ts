// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Stages the Semanggi core, vector worker and unsigned development manifest for desktop packaging.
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
  readonly corePath: string;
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
  if (input.signing === "signed") {
    throw new Error(
      "Signing is not verified by this staging tool; refusing to claim signed status.",
    );
  }
  if (!NodeFS.existsSync(input.workerPath))
    throw new Error(`Worker binary not found: ${input.workerPath}`);
  if (!NodeFS.existsSync(input.corePath))
    throw new Error(`Core binary not found: ${input.corePath}`);
  if (!NodeFS.existsSync(input.modelManifestPath))
    throw new Error(`Model manifest not found: ${input.modelManifestPath}`);
  if (input.artifactPath && !NodeFS.existsSync(input.artifactPath))
    throw new Error(`Artifact not found: ${input.artifactPath}`);
  if (NodeFS.existsSync(input.outDir))
    throw new Error(`Stage destination already exists: ${input.outDir}`);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- CLI staging defaults to its build host.
  const coreName = (input.target?.os ?? NodeOS.platform()).startsWith("win")
    ? "semanggi-core-headless.exe"
    : "semanggi-core-headless";
  const workerName = coreName.endsWith(".exe")
    ? "semanggi-vector-worker.exe"
    : "semanggi-vector-worker";
  NodeFS.mkdirSync(NodePath.dirname(input.outDir), { recursive: true });
  NodeFS.mkdirSync(input.outDir);
  const stagedWorker = NodePath.join(input.outDir, workerName);
  const stagedCore = NodePath.join(input.outDir, coreName);
  NodeFS.copyFileSync(input.workerPath, stagedWorker);
  NodeFS.chmodSync(stagedWorker, 0o755);
  NodeFS.copyFileSync(input.corePath, stagedCore);
  NodeFS.chmodSync(stagedCore, 0o755);
  NodeFS.copyFileSync(input.modelManifestPath, NodePath.join(input.outDir, "model-manifest.json"));
  const manifest: ReleaseManifest = {
    stageSchemaVersion: 2,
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
    coreSha256: sha256(stagedCore),
    // Never claims more than was verified: signing is a release-environment step this script cannot perform.
    signing: "unsigned",
    feedUrl: `https://${SEMANGGI_IDENTITY.updateFeedHost}/feed`,
  };
  const check = verifyBundle(
    {
      artifactPath: input.artifactPath ?? stagedWorker,
      workerPath: stagedWorker,
      corePath: stagedCore,
      modelManifestPath: NodePath.join(input.outDir, "model-manifest.json"),
    },
    input.artifactPath ? manifest : { ...manifest, artifactSha256: manifest.workerSha256 },
  );
  if (!check.ok) throw new Error(`Staged bundle failed verification: ${check.reason}`);
  NodeFS.writeFileSync(
    NodePath.join(input.outDir, "semanggi-release.json"),
    JSON.stringify(manifest, null, 2),
    { flag: "wx" },
  );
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
    corePath: arg("core", `../semanggi-hub-core/target/release/semanggi-core-headless${exe}`)!,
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
