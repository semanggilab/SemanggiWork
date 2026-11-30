// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { verifyBundle, type ReleaseManifest } from "@t3tools/shared/semanggiUpdate";

const resourcePath = "apps/desktop/prod-resources/semanggi";

export const verifySemanggiDirectory = (
  dir: string,
  platform: "mac" | "linux" | "win",
  arch: "arm64" | "x64" | "universal" | undefined,
) => {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isDirectory()) throw new Error("Semanggi staging path is not a directory");
  const core = platform === "win" ? "semanggi-core-headless.exe" : "semanggi-core-headless";
  const worker = platform === "win" ? "semanggi-vector-worker.exe" : "semanggi-vector-worker";
  const expected = [core, worker, "model-manifest.json", "semanggi-release.json"].sort();
  const entries = NodeFS.readdirSync(dir).sort();
  if (entries.length !== expected.length || entries.some((entry, i) => entry !== expected[i])) {
    throw new Error("Semanggi staging files are missing or unexpected");
  }
  for (const name of expected) {
    if (!NodeFS.lstatSync(NodePath.join(dir, name)).isFile())
      throw new Error(`Invalid Semanggi staging file: ${name}`);
  }
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(dir, "semanggi-release.json"), "utf8"),
  ) as ReleaseManifest;
  const os = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  if (!arch || manifest.target?.os !== os || manifest.target?.arch !== arch)
    throw new Error("Semanggi staging target mismatch");
  const workerPath = NodePath.join(dir, worker);
  const result = verifyBundle(
    {
      artifactPath: workerPath,
      workerPath,
      corePath: NodePath.join(dir, core),
      modelManifestPath: NodePath.join(dir, "model-manifest.json"),
    },
    { ...manifest, artifactSha256: manifest.workerSha256 },
  );
  if (!result.ok) throw new Error(`Invalid Semanggi staging: ${result.reason}`);
  return true;
};

export const semanggiExtraResources = (
  root: string,
  platform: "mac" | "linux" | "win",
  arch: "arm64" | "x64" | "universal" | undefined,
) =>
  verifySemanggiDirectory(NodePath.join(root, resourcePath), platform, arch)
    ? ([{ from: resourcePath, to: "semanggi" }] as const)
    : [];

export const verifyPackagedSemanggiResources = (
  stagedDir: string,
  resourcesDir: string,
  platform: "mac" | "linux" | "win",
  arch: "arm64" | "x64" | "universal" | undefined,
) => {
  const packagedDir = NodePath.join(resourcesDir, "semanggi");
  const staged = verifySemanggiDirectory(stagedDir, platform, arch);
  const packaged = verifySemanggiDirectory(packagedDir, platform, arch);
  if (staged !== packaged) throw new Error("Semanggi staged and packaged resources differ");
  if (
    staged &&
    !NodeFS.readFileSync(NodePath.join(stagedDir, "semanggi-release.json")).equals(
      NodeFS.readFileSync(NodePath.join(packagedDir, "semanggi-release.json")),
    )
  )
    throw new Error("Semanggi packaged manifest differs from staging");
};
