// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// T3-SH-062: redacted diagnostic export, recovery/latency metrics, and a boundary audit over the domain store.
// The export carries counts, versions and error codes only: never names, titles, message text, claims or IDs.
import * as NodeSqlite from "node:sqlite";

const SECRET_SHAPES: ReadonlyArray<RegExp> = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{12,}/g,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\b[0-9a-f]{32,}\b/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

/** Final safety net over the whole export: anything credential-shaped is replaced. */
export const redactDeep = <A>(value: A): A =>
  JSON.parse(
    SECRET_SHAPES.reduce(
      (text, pattern) => text.replace(pattern, "[redacted]"),
      JSON.stringify(value),
    ),
  ) as A;

export class Metrics {
  private readonly samples = new Map<string, number[]>();
  private readonly counters = new Map<string, number>();
  record(name: string, milliseconds: number) {
    const list = this.samples.get(name) ?? [];
    list.push(milliseconds);
    this.samples.set(name, list);
  }
  count(name: string, by = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }
  snapshot() {
    const latency: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
    for (const [name, list] of this.samples) {
      const sorted = [...list].sort((a, b) => a - b);
      const at = (q: number) =>
        sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
      latency[name] = {
        count: sorted.length,
        p50: at(0.5),
        p95: at(0.95),
        max: sorted[sorted.length - 1]!,
      };
    }
    return { latency, counters: Object.fromEntries(this.counters) };
  }
}

export type DiagnosticInput = {
  readonly domainDbPath: string;
  readonly build: { readonly semanggi: string; readonly t3Tag: string; readonly t3Commit: string };
  readonly metrics?: Metrics;
  readonly now?: () => Date;
};

const countRows = (db: NodeSqlite.DatabaseSync, table: string): number | null => {
  try {
    return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  } catch {
    return null;
  }
};

const groupCounts = (
  db: NodeSqlite.DatabaseSync,
  table: string,
  column: string,
): Record<string, number> => {
  try {
    const rows = db
      .prepare(`SELECT ${column} AS k, COUNT(*) AS c FROM ${table} GROUP BY ${column}`)
      .all() as Array<{ k: string; c: number }>;
    return Object.fromEntries(rows.map((r) => [String(r.k), r.c]));
  } catch {
    return {};
  }
};

export const exportDiagnostics = (input: DiagnosticInput) => {
  const db = new NodeSqlite.DatabaseSync(input.domainDbPath, { readOnly: true });
  try {
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sh\\_%' ESCAPE '\\' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const bundle = {
      format: 1,
      generatedAt: (input.now ?? (() => new Date()))().toISOString(),
      build: input.build,
      compatibility: {
        domainSchemaVersion: (
          db.prepare("SELECT MAX(version) AS v FROM sh_migrations").get() as { v: number }
        ).v,
      },
      rowCounts: Object.fromEntries(tables.map((t) => [t, countRows(db, t)])),
      recovery: {
        createOperations: groupCounts(db, "sh_thread_create_operations", "state"),
        bindings: groupCounts(db, "sh_thread_bindings", "binding_state"),
        controlPlans: groupCounts(db, "sh_control_plans", "state"),
        importRuns: groupCounts(db, "sh_import_runs", "state"),
        contextDispatches: groupCounts(db, "sh_context_dispatches", "state"),
      },
      auditEvents: groupCounts(db, "sh_audit", "event_type"),
      integrity: (
        db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>
      ).map((r) => r.integrity_check),
      metrics: input.metrics?.snapshot() ?? { latency: {}, counters: {} },
      // Explicitly absent: database files, names, titles, message text, claims, paths, identifiers.
      excludes: [
        "database files",
        "names and titles",
        "message text",
        "evidence claims",
        "paths",
        "credentials",
      ],
    };
    return redactDeep(bundle);
  } finally {
    db.close();
  }
};

export type Finding = { readonly code: string; readonly count: number };

/** Invariant checks over the boundary tables. Returns findings only; never mutates. */
export const auditBoundaries = (domainDbPath: string, nowMs: number) => {
  const db = new NodeSqlite.DatabaseSync(domainDbPath, { readOnly: true });
  try {
    const one = (
      code: string,
      sqlText: string,
      ...params: Array<number | string>
    ): Finding | null => {
      try {
        const c = (db.prepare(sqlText).get(...params) as { c: number }).c;
        return c > 0 ? { code, count: c } : null;
      } catch {
        return null;
      }
    };
    const findings = [
      one(
        "approved_plan_expired",
        "SELECT COUNT(*) c FROM sh_control_plans WHERE state='APPROVED' AND expires_at < ?",
        nowMs,
      ),
      one(
        "approved_without_binding_hash",
        "SELECT COUNT(*) c FROM sh_control_plans WHERE state IN ('APPROVED','APPLIED') AND requires_approval=1 AND (approved_hash IS NULL OR approved_hash != op_hash OR approved_revision != plan_revision)",
      ),
      one(
        "applied_without_receipt",
        "SELECT COUNT(*) c FROM sh_control_plans WHERE state='APPLIED' AND receipt_json IS NULL",
      ),
      one(
        "binding_needs_reconciliation",
        "SELECT COUNT(*) c FROM sh_thread_bindings WHERE binding_state='NEEDS_RECONCILIATION'",
      ),
      one(
        "create_operation_unknown_outcome",
        "SELECT COUNT(*) c FROM sh_thread_create_operations WHERE state='NEEDS_RECONCILIATION'",
      ),
      one(
        "session_section_cross_project",
        "SELECT COUNT(*) c FROM sh_sessions s JOIN sh_sections x ON x.id=s.section_id WHERE x.project_id != s.project_id",
      ),
      one(
        "credential_shaped_evidence",
        "SELECT COUNT(*) c FROM sh_brain_evidence WHERE claim LIKE '%sk-%' OR claim LIKE '%Bearer %' OR claim LIKE '%BEGIN PRIVATE KEY%'",
      ),
      one(
        "archive_with_active_binding",
        "SELECT COUNT(*) c FROM sh_archive_sessions a JOIN sh_thread_bindings b ON b.session_id=a.id",
      ),
    ].filter((f): f is Finding => f !== null);
    return { findings, enforcementLimits: ENFORCEMENT_LIMITS };
  } finally {
    db.close();
  }
};

/** Boundaries Semanggi does not enforce itself; stated so a clean audit is not read as more than it is. */
export const ENFORCEMENT_LIMITS: ReadonlyArray<string> = [
  "Provider processes and their tools run under T3's permission model; Semanggi does not sandbox them.",
  "Scope checks cover the Semanggi RPC namespace; native T3 RPC methods keep T3's own authorization.",
  "Redaction removes credential-shaped text by pattern; free-form secrets without a recognizable shape are not detected.",
  "The audit reads the domain store; native database contents and provider-side logs are not inspected.",
  "A local user with filesystem access to the profile can read both databases; no at-rest encryption is added.",
];
