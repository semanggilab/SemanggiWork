// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { verifyBundle } from "../packages/shared/src/semanggiUpdate.ts";
import { stageSemanggiRelease } from "./semanggi-stage-release.ts";

it("stages the worker with a verifiable manifest and never claims signing", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-stage-"));
  try {
    const worker = NodePath.join(dir, "semanggi-vector-worker");
    const model = NodePath.join(dir, "model-manifest.json");
    NodeFS.writeFileSync(worker, "worker-bytes");
    NodeFS.writeFileSync(model, "{}");
    const out = NodePath.join(dir, "out");
    const manifest = stageSemanggiRelease({
      workerPath: worker,
      modelManifestPath: model,
      outDir: out,
      semanggiVersion: "0.1.0",
      t3Tag: "v0.1.7",
      t3Commit: "a",
      productCommit: "b",
    });
    assert.equal(manifest.signing, "unsigned");
    assert.equal(manifest.domainSchemaVersion, 26);
    assert.isTrue(NodeFS.existsSync(NodePath.join(out, "semanggi-release.json")));
    const staged = NodePath.join(out, "semanggi-vector-worker");
    assert.deepEqual(
      verifyBundle(
        { artifactPath: staged, workerPath: staged },
        { ...manifest, artifactSha256: manifest.workerSha256 },
      ),
      { ok: true },
    );
    NodeFS.appendFileSync(staged, "x");
    assert.deepEqual(
      verifyBundle(
        { artifactPath: staged, workerPath: staged },
        { ...manifest, artifactSha256: manifest.workerSha256 },
      ),
      { ok: false, reason: "artifact_hash_mismatch" },
    );
    assert.throws(() =>
      stageSemanggiRelease({
        workerPath: NodePath.join(dir, "missing"),
        modelManifestPath: model,
        outDir: out,
        semanggiVersion: "0",
        t3Tag: "t",
        t3Commit: "c",
        productCommit: "p",
      }),
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
