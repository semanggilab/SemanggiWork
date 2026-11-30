// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import { assert, it } from "@effect/vitest";
import { verifyBundle } from "../packages/shared/src/semanggiUpdate.ts";
import { stageSemanggiRelease } from "./semanggi-stage-release.ts";
import {
  semanggiExtraResources,
  verifyPackagedSemanggiResources,
} from "./lib/semanggi-staged-resources.ts";

it("stages the worker with a verifiable manifest and never claims signing", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-stage-"));
  try {
    const worker = NodePath.join(dir, "semanggi-vector-worker");
    const model = NodePath.join(dir, "model-manifest.json");
    const core = NodePath.join(dir, "core");
    NodeFS.writeFileSync(worker, "worker-bytes");
    NodeFS.writeFileSync(core, "core-bytes");
    NodeFS.writeFileSync(model, "{}");
    const out = NodePath.join(dir, "out");
    const manifest = stageSemanggiRelease({
      workerPath: worker,
      corePath: core,
      modelManifestPath: model,
      outDir: out,
      semanggiVersion: "0.1.0",
      t3Tag: "v0.1.7",
      t3Commit: "a",
      productCommit: "b",
      target: { os: "darwin", arch: "arm64" },
    });
    assert.equal(manifest.signing, "unsigned");
    assert.equal(manifest.domainSchemaVersion, 26);
    assert.isTrue(NodeFS.existsSync(NodePath.join(out, "semanggi-release.json")));
    const staged = NodePath.join(out, "semanggi-vector-worker");
    assert.deepEqual(
      verifyBundle(
        {
          artifactPath: staged,
          workerPath: staged,
          corePath: NodePath.join(out, "semanggi-core-headless"),
          modelManifestPath: NodePath.join(out, "model-manifest.json"),
        },
        { ...manifest, artifactSha256: manifest.workerSha256 },
      ),
      { ok: true },
    );
    NodeFS.appendFileSync(staged, "x");
    assert.deepEqual(
      verifyBundle(
        {
          artifactPath: staged,
          workerPath: staged,
          corePath: NodePath.join(out, "semanggi-core-headless"),
          modelManifestPath: NodePath.join(out, "model-manifest.json"),
        },
        { ...manifest, artifactSha256: manifest.workerSha256 },
      ),
      { ok: false, reason: "artifact_hash_mismatch" },
    );
    assert.throws(() =>
      stageSemanggiRelease({
        workerPath: NodePath.join(dir, "missing"),
        corePath: core,
        modelManifestPath: model,
        outDir: out,
        semanggiVersion: "0",
        t3Tag: "t",
        t3Commit: "c",
        productCommit: "p",
      }),
    );
    const guarded = NodePath.join(dir, "guarded");
    NodeFS.mkdirSync(guarded);
    NodeFS.writeFileSync(NodePath.join(guarded, "sentinel"), "keep");
    assert.throws(
      () =>
        stageSemanggiRelease({
          workerPath: worker,
          corePath: core,
          modelManifestPath: model,
          outDir: guarded,
          semanggiVersion: "0",
          t3Tag: "t",
          t3Commit: "c",
          productCommit: "p",
          signing: "signed",
        }),
      /signing.*not verified/i,
    );
    assert.equal(NodeFS.readFileSync(NodePath.join(guarded, "sentinel"), "utf8"), "keep");
    assert.throws(
      () =>
        stageSemanggiRelease({
          workerPath: worker,
          corePath: core,
          modelManifestPath: model,
          outDir: guarded,
          semanggiVersion: "0",
          t3Tag: "t",
          t3Commit: "c",
          productCommit: "p",
        }),
      /already exists/,
    );
    assert.equal(NodeFS.readFileSync(NodePath.join(guarded, "sentinel"), "utf8"), "keep");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("after-pack hook rejects incomplete packaged Semanggi resources on Linux", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-hook-"));
  try {
    NodeFS.mkdirSync(NodePath.join(dir, "resources/semanggi"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "resources/semanggi/incomplete"), "x");
    const afterPack = NodeModule.createRequire(import.meta.url)(
      "./prepare-server-compile-cache.cjs",
    ) as (context: unknown) => Promise<void>;
    let failed = false;
    try {
      await afterPack({
        appOutDir: dir,
        electronPlatformName: "linux",
        arch: 1,
        packager: { appInfo: { productFilename: "fixture" } },
      });
    } catch {
      failed = true;
    }
    assert.isTrue(failed);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("desktop packaging checks staged payloads and target before including them", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-package-"));
  try {
    assert.deepEqual(semanggiExtraResources(dir, "mac", "arm64"), []);
    const worker = NodePath.join(dir, "worker-input");
    const core = NodePath.join(dir, "core-input");
    const model = NodePath.join(dir, "model-input");
    NodeFS.writeFileSync(worker, "worker");
    NodeFS.writeFileSync(core, "core");
    NodeFS.writeFileSync(model, "model");
    const out = NodePath.join(dir, "apps/desktop/prod-resources/semanggi");
    stageSemanggiRelease({
      workerPath: worker,
      corePath: core,
      modelManifestPath: model,
      outDir: out,
      semanggiVersion: "0",
      t3Tag: "t",
      t3Commit: "c",
      productCommit: "p",
      target: { os: "darwin", arch: "arm64" },
    });
    assert.lengthOf(semanggiExtraResources(dir, "mac", "arm64"), 1);
    const resources = NodePath.join(dir, "packaged-resources");
    NodeFS.cpSync(out, NodePath.join(resources, "semanggi"), { recursive: true });
    verifyPackagedSemanggiResources(out, resources, "mac", "arm64");
    const packagedCore = NodePath.join(resources, "semanggi", "semanggi-core-headless");
    NodeFS.writeFileSync(packagedCore, "tampered");
    assert.throws(
      () => verifyPackagedSemanggiResources(out, resources, "mac", "arm64"),
      /hash_mismatch/,
    );
    NodeFS.writeFileSync(packagedCore, "core");
    NodeFS.rmSync(NodePath.join(resources, "semanggi"), { recursive: true });
    assert.throws(
      () => verifyPackagedSemanggiResources(out, resources, "mac", "arm64"),
      /resources differ/,
    );
    assert.throws(() => semanggiExtraResources(dir, "mac", "x64"), /target mismatch/);
    assert.throws(() => semanggiExtraResources(dir, "linux", "arm64"), /target mismatch/);
    for (const [name, original] of [
      ["semanggi-vector-worker", "worker"],
      ["semanggi-core-headless", "core"],
      ["model-manifest.json", "model"],
    ]) {
      const file = NodePath.join(out, name!);
      NodeFS.writeFileSync(file, "tampered");
      assert.throws(() => semanggiExtraResources(dir, "mac", "arm64"), /hash_mismatch/);
      NodeFS.writeFileSync(file, original!);
    }
    NodeFS.writeFileSync(NodePath.join(out, "unexpected"), "extra");
    assert.throws(() => semanggiExtraResources(dir, "mac", "arm64"), /unexpected/);
    NodeFS.unlinkSync(NodePath.join(out, "unexpected"));
    const manifestPath = NodePath.join(out, "semanggi-release.json");
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    NodeFS.writeFileSync(manifestPath, JSON.stringify({ ...manifest, stageSchemaVersion: 1 }));
    assert.throws(
      () => semanggiExtraResources(dir, "mac", "arm64"),
      /unsupported_manifest_version/,
    );
    NodeFS.unlinkSync(NodePath.join(out, "semanggi-release.json"));
    assert.throws(() => semanggiExtraResources(dir, "mac", "arm64"), /missing/);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
