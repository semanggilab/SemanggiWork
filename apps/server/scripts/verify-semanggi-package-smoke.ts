// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalFetch:off
// AT-11 package smoke: run the BUILT bundle (dist/bin.mjs) against a previous-version (schema 25) profile,
// verify forward migration + user data, then roll back from a pre-update backup and verify the old state.
// Usage (from apps/server, after `vp pack`): node scripts/verify-semanggi-package-smoke.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { createBackup } from "../src/semanggi/Backup.ts";

const results: Array<{ check: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ check: name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-smoke-"));
const bundle = NodePath.resolve("dist/bin.mjs");
const port = 13997;

const run = async (label: string) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      bundle,
      "start",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--base-dir",
      home,
      "--no-browser",
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH } },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 90_000);
    const tick = setInterval(() => {
      if (/pairingUrl:|listening|Server ready/i.test(out)) {
        clearTimeout(timer);
        clearInterval(tick);
        resolve(true);
      }
      if (child.exitCode !== null) {
        clearTimeout(timer);
        clearInterval(tick);
        resolve(false);
      }
    }, 200);
  });
  let health = false;
  if (ready) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      health = response.status < 500;
    } catch {
      health = false;
    }
  }
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("close", resolve));
  check(
    `${label}: bundle starts and serves`,
    ready && health,
    ready ? `http=${health}` : out.slice(-300),
  );
};

const findDomainDb = () => {
  const stack = [home];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const abs = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.name === "semanggi.sqlite") return abs;
    }
  }
  return null;
};
const versions = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return (
      db.prepare("SELECT version FROM sh_migrations ORDER BY version").all() as Array<{
        version: number;
      }>
    ).map((r) => r.version);
  } finally {
    db.close();
  }
};

try {
  // 1. fresh install creates the current schema
  await run("fresh install");
  const domain = findDomainDb();
  check("domain database created by the bundle", domain !== null, domain ?? "not found");
  if (!domain) throw new Error("no domain db");
  const native = NodePath.join(NodePath.dirname(domain), "statev2.sqlite");
  check("current schema is 26", versions(domain).at(-1) === 26, String(versions(domain).at(-1)));

  // 2. turn it into a previous-version (25) profile with user data
  const db = new NodeSqlite.DatabaseSync(domain);
  db.exec(`DROP TRIGGER sh_archive_messages_readonly_update; DROP TRIGGER sh_archive_messages_readonly_delete;
    DROP TABLE sh_archive_messages; DROP TABLE sh_archive_sessions; DROP TABLE sh_import_map; DROP TABLE sh_import_runs;
    DELETE FROM sh_migrations WHERE version = 26;
    INSERT INTO sh_projects(id,name,normalized_name) VALUES ('keep-1','Riset lama','riset lama');`);
  db.close();
  check("fixture is schema 25 with user data", versions(domain).at(-1) === 25);

  // 3. pre-update backup (what the update coordinator takes before trial)
  const backupDir = NodePath.join(home, "pre-update-backup");
  const backup = createBackup({
    domainDbPath: domain,
    nativeDbPath: native,
    attachmentsDir: NodePath.join(NodePath.dirname(domain), "attachments"),
    destination: backupDir,
    build: { semanggi: "0.1.0", t3Tag: "v0.1.7", t3Commit: "prev" },
  });
  check("pre-update backup complete", backup.status === "complete");

  // 4. upgrade: the new bundle migrates the old profile forward and keeps data
  await run("upgrade from previous version");
  const dbUp = new NodeSqlite.DatabaseSync(domain, { readOnly: true });
  const kept = (
    dbUp.prepare("SELECT COUNT(*) c FROM sh_projects WHERE id='keep-1'").get() as { c: number }
  ).c;
  const integrity = (dbUp.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
    .integrity_check;
  dbUp.close();
  check("migrated forward to 26", versions(domain).at(-1) === 26);
  check("user data preserved across upgrade", kept === 1);
  check("integrity ok after upgrade", integrity === "ok");

  // 5. rollback before commit: restore both snapshots, previous schema is back
  for (const [file, live] of [
    ["semanggi.sqlite", domain],
    ["native.sqlite", native],
  ] as const) {
    for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(`${live}${suffix}`, { force: true });
    NodeFS.copyFileSync(NodePath.join(backupDir, file), live);
  }
  check(
    "rollback restores schema 25 and data",
    versions(domain).at(-1) === 25 &&
      new NodeSqlite.DatabaseSync(domain, { readOnly: true })
        .prepare("SELECT COUNT(*) c FROM sh_projects WHERE id='keep-1'")
        .get()!.c === 1,
  );
  await run("after rollback (re-upgrade works)");
  check("re-upgrade to 26 after rollback", versions(domain).at(-1) === 26);
} catch (error) {
  check("script completed", false, error instanceof Error ? error.message : String(error));
} finally {
  NodeFS.rmSync(home, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(JSON.stringify({ total: results.length, failed, results }, null, 2).slice(0, 4000));
process.exit(failed ? 1 : 0);
