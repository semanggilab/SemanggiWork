// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { normalizeName } from "./casefold.ts";
import * as NodeCrypto from "node:crypto";
import { sessionIdForThread } from "./DiscoveryIdentity.ts";

export const UNASSIGNED_PROJECT_ID = "00000000-0000-0000-0000-000000000001";

export class SemanggiMigrationError extends Schema.TaggedError<SemanggiMigrationError>()(
  "SemanggiMigrationError",
  { message: Schema.String },
) {}

const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS sh_migrations (version INTEGER PRIMARY KEY)`;
        const versions = yield* sql<{
          version: number;
        }>`SELECT version FROM sh_migrations ORDER BY version`;
        if (versions.some(({ version }, index) => version !== index + 1 || version > 26)) {
          return yield* new SemanggiMigrationError({
            message: "Unsupported Semanggi database migration version.",
          });
        }
        yield* sql`CREATE TABLE IF NOT EXISTS sh_projects (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT NOT NULL UNIQUE,
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0), archived_at TEXT
        )`;
        yield* sql`CREATE TABLE IF NOT EXISTS sh_sections (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES sh_projects(id),
          parent_id TEXT REFERENCES sh_sections(id), name TEXT NOT NULL,
          normalized_name TEXT NOT NULL, depth INTEGER NOT NULL CHECK (depth BETWEEN 1 AND 4),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
          UNIQUE(project_id, parent_id, normalized_name)
        )`;
        yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS sh_root_section_names
          ON sh_sections(project_id, normalized_name) WHERE parent_id IS NULL`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_section_parent_insert
          BEFORE INSERT ON sh_sections WHEN
          (NEW.parent_id IS NULL AND NEW.depth != 1) OR
          (NEW.parent_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM sh_sections p WHERE p.id = NEW.parent_id
            AND p.project_id = NEW.project_id AND p.depth + 1 = NEW.depth
          )) BEGIN SELECT RAISE(ABORT, 'invalid section parent'); END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_section_parent_update
          BEFORE UPDATE OF parent_id, project_id, depth ON sh_sections WHEN
          (NEW.parent_id IS NULL AND NEW.depth != 1) OR
          (NEW.parent_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM sh_sections p WHERE p.id = NEW.parent_id
            AND p.project_id = NEW.project_id AND p.depth + 1 = NEW.depth
          )) OR EXISTS (
            WITH RECURSIVE ancestors(id, parent_id) AS (
              SELECT id, parent_id FROM sh_sections WHERE id = NEW.parent_id
              UNION SELECT s.id, s.parent_id FROM sh_sections s JOIN ancestors a ON s.id = a.parent_id
            ) SELECT 1 FROM ancestors WHERE id = NEW.id
          ) BEGIN SELECT RAISE(ABORT, 'invalid section parent'); END`;
        yield* sql`CREATE TABLE IF NOT EXISTS sh_sessions (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES sh_projects(id),
          section_id TEXT REFERENCES sh_sections(id), mode TEXT NOT NULL CHECK (mode IN ('work','code')),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
        )`;
        yield* sql`CREATE TABLE IF NOT EXISTS sh_thread_bindings (
          session_id TEXT PRIMARY KEY REFERENCES sh_sessions(id), environment_id TEXT NOT NULL,
          t3_thread_id TEXT NOT NULL, binding_state TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
          UNIQUE(environment_id, t3_thread_id)
        )`;
        yield* sql`CREATE TABLE IF NOT EXISTS sh_commands (
          environment_id TEXT NOT NULL, project_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          actor_id TEXT NOT NULL, request_identity TEXT NOT NULL, result_revision INTEGER NOT NULL,
          PRIMARY KEY(environment_id, project_id, idempotency_key)
        )`;
        yield* sql`CREATE TABLE IF NOT EXISTS sh_audit (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL,
          environment_id TEXT NOT NULL, request_id TEXT NOT NULL, event_type TEXT NOT NULL,
          session_id TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        )`;
        yield* sql`CREATE INDEX IF NOT EXISTS sh_sections_by_project ON sh_sections(project_id, parent_id)`;
        yield* sql`CREATE INDEX IF NOT EXISTS sh_sessions_by_project ON sh_sessions(project_id, section_id)`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_session_section_insert
          BEFORE INSERT ON sh_sessions WHEN NEW.section_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM sh_sections s WHERE s.id = NEW.section_id AND s.project_id = NEW.project_id
          ) BEGIN SELECT RAISE(ABORT, 'section belongs to another project'); END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_session_section_update
          BEFORE UPDATE OF section_id, project_id ON sh_sessions WHEN NEW.section_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM sh_sections s WHERE s.id = NEW.section_id AND s.project_id = NEW.project_id
          ) BEGIN SELECT RAISE(ABORT, 'section belongs to another project'); END`;
        yield* sql`INSERT INTO sh_projects(id,name,normalized_name)
          VALUES (${UNASSIGNED_PROJECT_ID}, 'Unassigned', 'unassigned')
          ON CONFLICT(id) DO NOTHING`;
        const unassigned = yield* sql<{
          name: string;
          normalized_name: string;
          archived_at: string | null;
        }>`
          SELECT name, normalized_name, archived_at FROM sh_projects WHERE id = ${UNASSIGNED_PROJECT_ID}`;
        if (
          unassigned[0]?.name !== "Unassigned" ||
          unassigned[0].normalized_name !== "unassigned" ||
          unassigned[0].archived_at !== null
        ) {
          return yield* new SemanggiMigrationError({ message: "Invalid Unassigned project." });
        }
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_unassigned_no_delete
          BEFORE DELETE ON sh_projects WHEN OLD.id = '00000000-0000-0000-0000-000000000001'
          BEGIN SELECT RAISE(ABORT, 'cannot delete Unassigned'); END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_unassigned_no_change
          BEFORE UPDATE OF id, name, normalized_name, archived_at ON sh_projects
          WHEN OLD.id = '00000000-0000-0000-0000-000000000001'
          AND (NEW.id != OLD.id OR NEW.name != OLD.name OR NEW.normalized_name != OLD.normalized_name OR NEW.archived_at IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'cannot modify Unassigned'); END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_unassigned_no_id_change
          BEFORE UPDATE OF id ON sh_projects
          WHEN OLD.id = '00000000-0000-0000-0000-000000000001' AND NEW.id != OLD.id
          BEGIN SELECT RAISE(ABORT, 'cannot modify Unassigned'); END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS sh_section_children_consistent
          BEFORE UPDATE OF project_id, depth ON sh_sections
          WHEN EXISTS (SELECT 1 FROM sh_sections c WHERE c.parent_id = OLD.id
            AND (c.project_id != NEW.project_id OR c.depth != NEW.depth + 1))
          OR EXISTS (SELECT 1 FROM sh_sessions s WHERE s.section_id = OLD.id AND s.project_id != NEW.project_id)
          BEGIN SELECT RAISE(ABORT, 'section has dependent records'); END`;
        yield* sql`INSERT OR IGNORE INTO sh_migrations(version) VALUES (1)`;
        yield* sql`INSERT OR IGNORE INTO sh_migrations(version) VALUES (2)`;
        if (!versions.some(({ version }) => version === 3)) {
          const projects = yield* sql<{
            id: string;
            name: string;
          }>`SELECT id, name FROM sh_projects`;
          for (const project of projects) {
            yield* sql`UPDATE sh_projects SET normalized_name = ${normalizeName(project.name)} WHERE id = ${project.id}`;
          }
          const sections = yield* sql<{
            id: string;
            name: string;
          }>`SELECT id, name FROM sh_sections`;
          for (const section of sections) {
            yield* sql`UPDATE sh_sections SET normalized_name = ${normalizeName(section.name)} WHERE id = ${section.id}`;
          }
          yield* sql`INSERT INTO sh_migrations(version) VALUES (3)`;
        }
        yield* sql`INSERT OR IGNORE INTO sh_migrations(version) VALUES (4)`;
        if (!versions.some(({ version }) => version === 5)) {
          const commands = yield* sql<{
            environment_id: string;
            project_id: string;
            idempotency_key: string;
            request_identity: string;
          }>`
            SELECT environment_id, project_id, idempotency_key, request_identity FROM sh_commands`;
          for (const command of commands) {
            const hash = NodeCrypto.createHash("sha256")
              .update(command.request_identity)
              .digest("hex");
            yield* sql`UPDATE sh_commands SET request_identity = ${hash} WHERE environment_id = ${command.environment_id}
              AND project_id = ${command.project_id} AND idempotency_key = ${command.idempotency_key}`;
          }
          yield* sql`INSERT INTO sh_migrations(version) VALUES (5)`;
        }
        if (!versions.some(({ version }) => version === 6)) {
          yield* sql`ALTER TABLE sh_audit RENAME COLUMN session_id TO entity_id`;
          yield* sql`ALTER TABLE sh_audit ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'session'`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (6)`;
        }
        if (!versions.some(({ version }) => version === 7)) {
          yield* sql`CREATE TABLE sh_thread_create_operations (
            environment_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, actor_id TEXT NOT NULL,
            request_id TEXT NOT NULL, request_hash TEXT NOT NULL, request_payload TEXT NOT NULL,
            session_id TEXT NOT NULL UNIQUE REFERENCES sh_sessions(id), command_id TEXT NOT NULL UNIQUE,
            thread_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN
              ('PREPARED', 'DISPATCHED', 'NATIVE_CONFIRMED', 'BOUND', 'REJECTED', 'NEEDS_RECONCILIATION')),
            native_sequence INTEGER, revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
            PRIMARY KEY(environment_id, idempotency_key), UNIQUE(environment_id, thread_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (7)`;
        }
        if (!versions.some(({ version }) => version === 8)) {
          yield* sql`CREATE TABLE sh_ingestion_checkpoints (
            environment_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL CHECK (cursor >= 0),
            high_water INTEGER NOT NULL CHECK (high_water >= 0),
            state TEXT NOT NULL CHECK (state IN ('CATCHING_UP', 'RECONCILING'))
          )`;
          yield* sql`CREATE TABLE sh_inbox (
            environment_id TEXT NOT NULL, source_sequence INTEGER NOT NULL CHECK (source_sequence > 0),
            event_id TEXT NOT NULL, event_hash TEXT NOT NULL,
            PRIMARY KEY(environment_id, source_sequence), UNIQUE(environment_id, event_id)
          )`;
          yield* sql`CREATE TABLE sh_thread_refresh_queue (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
            source_sequence INTEGER NOT NULL CHECK (source_sequence > 0),
            PRIMARY KEY(environment_id, thread_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (8)`;
        }
        if (!versions.some(({ version }) => version === 9)) {
          yield* sql`CREATE TABLE sh_native_projection (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, source_sequence INTEGER NOT NULL,
            title TEXT NOT NULL, deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
            PRIMARY KEY(environment_id, thread_id)
          )`;
          yield* sql`CREATE TABLE sh_message_projection (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
            source_sequence INTEGER NOT NULL, role TEXT NOT NULL, content_hash TEXT NOT NULL,
            deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
            PRIMARY KEY(environment_id, thread_id, message_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (9)`;
        }
        if (!versions.some(({ version }) => version === 10)) {
          yield* sql`ALTER TABLE sh_thread_create_operations ADD COLUMN recovery_order INTEGER NOT NULL DEFAULT 0`;
          yield* sql`ALTER TABLE sh_thread_create_operations ADD COLUMN created_at_ms INTEGER NOT NULL DEFAULT 0`;
          yield* sql`CREATE TRIGGER sh_pending_session_no_move BEFORE UPDATE OF project_id, section_id, mode ON sh_sessions
            WHEN EXISTS (SELECT 1 FROM sh_thread_create_operations op WHERE op.session_id = OLD.id AND op.state != 'BOUND')
            BEGIN SELECT RAISE(ABORT, 'pending create session cannot be moved'); END`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (10)`;
        }
        if (!versions.some(({ version }) => version === 11)) {
          yield* sql`ALTER TABLE sh_thread_refresh_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
          yield* sql`ALTER TABLE sh_thread_refresh_queue ADD COLUMN retry_at_ms INTEGER NOT NULL DEFAULT 0`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (11)`;
        }
        if (!versions.some(({ version }) => version === 12)) {
          yield* sql`ALTER TABLE sh_thread_refresh_queue ADD COLUMN force_snapshot INTEGER NOT NULL DEFAULT 0 CHECK(force_snapshot IN (0,1))`;
          yield* sql`CREATE TABLE sh_reconciliation (
            environment_id TEXT PRIMARY KEY, base_sequence INTEGER NOT NULL CHECK(base_sequence >= 0),
            after_thread_id TEXT NOT NULL DEFAULT ''
          )`;
          yield* sql`CREATE TABLE sh_discovery_pending (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('work','code')),
            request_id TEXT NOT NULL, PRIMARY KEY(environment_id,thread_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (12)`;
        }
        if (!versions.some(({ version }) => version === 13)) {
          yield* sql`CREATE TABLE sh_reconciliation_items (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, mode TEXT CHECK(mode IS NULL OR mode IN ('work','code')),
            PRIMARY KEY(environment_id,thread_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (13)`;
        }
        if (!versions.some(({ version }) => version === 14)) {
          yield* sql`ALTER TABLE sh_reconciliation_items ADD COLUMN session_id TEXT`;
          yield* sql`ALTER TABLE sh_reconciliation_items ADD COLUMN will_create INTEGER NOT NULL DEFAULT 0 CHECK(will_create IN (0,1))`;
          const staged = yield* sql<{
            environment_id: string;
            thread_id: string;
          }>`SELECT environment_id,thread_id FROM sh_reconciliation_items`;
          for (const row of staged) {
            yield* sql`UPDATE sh_reconciliation_items SET session_id=${sessionIdForThread(row.environment_id, row.thread_id)}
              WHERE environment_id=${row.environment_id} AND thread_id=${row.thread_id}`;
          }
          yield* sql`INSERT INTO sh_migrations(version) VALUES (14)`;
        }
        if (!versions.some(({ version }) => version === 15)) {
          yield* sql`CREATE TABLE sh_ingestion_checkpoints_v15 (
            environment_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL CHECK (cursor >= 0),
            high_water INTEGER NOT NULL CHECK (high_water >= 0),
            state TEXT NOT NULL CHECK (state IN ('CATCHING_UP', 'LIVE', 'RECONCILING'))
          )`;
          yield* sql`INSERT INTO sh_ingestion_checkpoints_v15(environment_id,cursor,high_water,state)
            SELECT environment_id,cursor,high_water,state FROM sh_ingestion_checkpoints`;
          yield* sql`DROP TABLE sh_ingestion_checkpoints`;
          yield* sql`ALTER TABLE sh_ingestion_checkpoints_v15 RENAME TO sh_ingestion_checkpoints`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (15)`;
        }
        if (!versions.some(({ version }) => version === 16)) {
          const sectionColumns = yield* sql<{ name: string }>`PRAGMA table_info(sh_sections)`;
          if (!sectionColumns.some(({ name }) => name === "position")) {
            yield* sql`ALTER TABLE sh_sections ADD COLUMN position INTEGER NOT NULL DEFAULT 0`;
          }
          yield* sql`UPDATE sh_sections SET position = rowid WHERE position = 0`;
          // A subtree move updates every descendant in one transaction. Parent/depth integrity is
          // enforced by the domain operation rather than a row trigger that cannot observe the batch.
          yield* sql`DROP TRIGGER IF EXISTS sh_section_parent_update`;
          yield* sql`CREATE TRIGGER sh_section_parent_update
            BEFORE UPDATE OF parent_id, project_id ON sh_sections WHEN
            (NEW.parent_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM sh_sections p WHERE p.id = NEW.parent_id
              AND p.project_id = NEW.project_id
            )) OR EXISTS (
              WITH RECURSIVE ancestors(id, parent_id) AS (
                SELECT id, parent_id FROM sh_sections WHERE id = NEW.parent_id
                UNION SELECT s.id, s.parent_id FROM sh_sections s JOIN ancestors a ON s.id = a.parent_id
              ) SELECT 1 FROM ancestors WHERE id = NEW.id
            ) BEGIN SELECT RAISE(ABORT, 'invalid section parent'); END`;
          yield* sql`DROP TRIGGER IF EXISTS sh_section_children_consistent`;
          yield* sql`CREATE TRIGGER sh_section_children_consistent
            BEFORE UPDATE OF project_id ON sh_sections
            WHEN EXISTS (SELECT 1 FROM sh_sections c WHERE c.parent_id = OLD.id
              AND c.project_id != NEW.project_id)
            OR EXISTS (SELECT 1 FROM sh_sessions s WHERE s.section_id = OLD.id AND s.project_id != NEW.project_id)
            BEGIN SELECT RAISE(ABORT, 'section has dependent records'); END`;
          yield* sql`CREATE INDEX IF NOT EXISTS sh_sections_ordered ON sh_sections(project_id, parent_id, position)`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (16)`;
        }
        if (!versions.some(({ version }) => version === 17)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_workspace_links (
            project_id TEXT NOT NULL REFERENCES sh_projects(id),
            environment_id TEXT NOT NULL,
            t3_project_id TEXT NOT NULL,
            is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
            PRIMARY KEY (project_id, environment_id, t3_project_id)
          )`;
          yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS sh_workspace_links_default
            ON sh_workspace_links(project_id, environment_id) WHERE is_default = 1`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (17)`;
        }
        if (!versions.some(({ version }) => version === 18)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_vector_chunks (
            generation TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
            message_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal >= 0), record_id TEXT NOT NULL,
            source_sequence INTEGER NOT NULL, source_hash TEXT NOT NULL, chunker_version TEXT NOT NULL,
            start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, content_hash TEXT NOT NULL,
            record_version INTEGER NOT NULL CHECK(record_version > 0), deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
            PRIMARY KEY(generation, environment_id, thread_id, message_id, ordinal),
            UNIQUE(generation, record_id)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_vector_jobs (
            operation_id TEXT PRIMARY KEY, generation TEXT NOT NULL, record_id TEXT NOT NULL,
            record_version INTEGER NOT NULL CHECK(record_version > 0), content_hash TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('UPSERT','DELETE')),
            UNIQUE(generation, record_id),
            FOREIGN KEY(generation, record_id) REFERENCES sh_vector_chunks(generation, record_id)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (18)`;
        }
        if (!versions.some(({ version }) => version === 19)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_vector_generations (
            generation TEXT PRIMARY KEY, model_digest TEXT NOT NULL CHECK(length(model_digest) > 0)
          )`;
          yield* sql`INSERT OR IGNORE INTO sh_vector_generations(generation,model_digest)
            SELECT DISTINCT generation, 'legacy-unverified' FROM sh_vector_chunks`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (19)`;
        }
        if (!versions.some(({ version }) => version === 20)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_source_admissions (
            environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
            project_id TEXT NOT NULL REFERENCES sh_projects(id), source_sequence INTEGER NOT NULL,
            source_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('allowed','redacted','excluded','secret')),
            revision INTEGER NOT NULL CHECK(revision > 0), PRIMARY KEY(environment_id,thread_id,message_id)
          )`;
          const vectorColumns = yield* sql<{ name: string }>`PRAGMA table_info(sh_vector_chunks)`;
          if (!vectorColumns.some(({ name }) => name === "admission_revision")) {
            yield* sql`ALTER TABLE sh_vector_chunks ADD COLUMN admission_revision INTEGER NOT NULL DEFAULT 0 CHECK(admission_revision >= 0)`;
          }
          yield* sql`UPDATE sh_vector_chunks SET deleted=1,record_version=record_version+1 WHERE deleted=0`;
          yield* sql`INSERT INTO sh_vector_jobs(operation_id,generation,record_id,record_version,content_hash,kind)
            SELECT lower(hex(randomblob(16))),generation,record_id,record_version,content_hash,'DELETE'
            FROM sh_vector_chunks WHERE 1
            ON CONFLICT(generation,record_id) DO UPDATE SET operation_id=excluded.operation_id,
              record_version=excluded.record_version,content_hash=excluded.content_hash,kind=excluded.kind`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (20)`;
        }
        if (!versions.some(({ version }) => version === 21)) {
          const jobColumns = yield* sql<{ name: string }>`PRAGMA table_info(sh_vector_jobs)`;
          if (!jobColumns.some(({ name }) => name === "attempts")) {
            yield* sql`ALTER TABLE sh_vector_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)`;
          }
          if (!jobColumns.some(({ name }) => name === "retry_at_ms")) {
            yield* sql`ALTER TABLE sh_vector_jobs ADD COLUMN retry_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(retry_at_ms >= 0)`;
          }
          yield* sql`INSERT INTO sh_migrations(version) VALUES (21)`;
        }
        if (!versions.some(({ version }) => version === 22)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_vector_source_state (
            generation TEXT NOT NULL REFERENCES sh_vector_generations(generation), environment_id TEXT NOT NULL,
            thread_id TEXT NOT NULL, message_id TEXT NOT NULL, source_sequence INTEGER NOT NULL,
            source_hash TEXT NOT NULL, admission_revision INTEGER NOT NULL,
            PRIMARY KEY(generation,environment_id,thread_id,message_id)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_vector_active_generation (
            environment_id TEXT PRIMARY KEY, generation TEXT NOT NULL REFERENCES sh_vector_generations(generation),
            source_cursor INTEGER NOT NULL CHECK(source_cursor >= 0)
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (22)`;
        }
        if (!versions.some(({ version }) => version === 23)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_context_dispatches (
            snapshot_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, project_id TEXT NOT NULL,
            session_id TEXT NOT NULL REFERENCES sh_sessions(id), thread_id TEXT NOT NULL,
            command_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('portable','native')),
            state TEXT NOT NULL CHECK(state IN ('DISPATCHED','ACCEPTED','NEEDS_RECONCILIATION'))
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (23)`;
        }
        if (!versions.some(({ version }) => version === 24)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_registry (
            environment_id TEXT NOT NULL, instance_ref TEXT NOT NULL, driver TEXT NOT NULL,
            model_slug TEXT NOT NULL, effort_id TEXT, efforts_json TEXT NOT NULL,
            health TEXT NOT NULL CHECK(health IN ('ready','warning','error','disabled')),
            capability TEXT NOT NULL CHECK(capability IN ('configured','unavailable')),
            quota TEXT NOT NULL CHECK(quota IN ('unknown','known')), observed_at INTEGER NOT NULL,
            PRIMARY KEY(environment_id,instance_ref,model_slug)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_revisions (
            id INTEGER PRIMARY KEY AUTOINCREMENT, environment_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('map','bootstrap')), content TEXT NOT NULL,
            content_hash TEXT NOT NULL, parent_revision INTEGER REFERENCES sh_brain_revisions(id),
            rollback_of INTEGER REFERENCES sh_brain_revisions(id), approved_by TEXT NOT NULL,
            approved_hash TEXT NOT NULL, created_at INTEGER NOT NULL
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_active (
            environment_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('map','bootstrap')),
            revision_id INTEGER NOT NULL REFERENCES sh_brain_revisions(id), PRIMARY KEY(environment_id,kind)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_drafts (
            id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('map','bootstrap')),
            base_revision INTEGER NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL,
            created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, applied_at INTEGER
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_settings (
            environment_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'manual' CHECK(mode IN ('manual','auto')),
            allow_unknown_quota INTEGER NOT NULL DEFAULT 1 CHECK(allow_unknown_quota IN (0,1))
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_route_decisions (
            id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
            path TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('manual','auto')),
            outcome TEXT NOT NULL CHECK(outcome IN ('MANUAL','SELECTED','REJECTED')),
            map_revision INTEGER, bootstrap_used INTEGER NOT NULL DEFAULT 0, instance_ref TEXT, model_slug TEXT,
            effort TEXT, class TEXT, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (24)`;
        }
        if (!versions.some(({ version }) => version === 25)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_control_plans (
            id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, actor_id TEXT NOT NULL,
            op_json TEXT NOT NULL, op_hash TEXT NOT NULL, plan_revision INTEGER NOT NULL DEFAULT 1,
            state TEXT NOT NULL CHECK(state IN ('PROPOSED','APPROVED','APPLIED','REJECTED','EXPIRED','SUPERSEDED','CONFLICTED')),
            requires_approval INTEGER NOT NULL CHECK(requires_approval IN (0,1)),
            expected_json TEXT NOT NULL, summary TEXT NOT NULL, expires_at INTEGER NOT NULL,
            approved_by TEXT, approved_hash TEXT, approved_revision INTEGER, approved_at INTEGER,
            apply_key TEXT, receipt_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_brain_evidence (
            id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, source_kind TEXT NOT NULL,
            claim TEXT NOT NULL, source_ref TEXT NOT NULL, observed_at INTEGER NOT NULL,
            class TEXT NOT NULL CHECK(class IN ('low','medium','high')),
            instance_ref TEXT NOT NULL, model_slug TEXT NOT NULL, effort TEXT NOT NULL,
            created_by TEXT NOT NULL, created_at INTEGER NOT NULL
          )`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (25)`;
        }
        if (!versions.some(({ version }) => version === 26)) {
          yield* sql`CREATE TABLE IF NOT EXISTS sh_import_runs (
            id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, importer_version INTEGER NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('STAGED','APPLIED','FAILED')),
            report_json TEXT NOT NULL, created_at INTEGER NOT NULL, applied_at INTEGER,
            UNIQUE(fingerprint, importer_version)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_import_map (
            run_id TEXT NOT NULL REFERENCES sh_import_runs(id), kind TEXT NOT NULL,
            old_id TEXT NOT NULL, new_id TEXT NOT NULL, PRIMARY KEY(run_id, kind, old_id)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_archive_sessions (
            id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES sh_import_runs(id),
            project_id TEXT NOT NULL REFERENCES sh_projects(id), section_id TEXT REFERENCES sh_sections(id),
            mode TEXT NOT NULL CHECK(mode IN ('work','code')), title TEXT NOT NULL,
            source_old_id TEXT NOT NULL, continued_session_id TEXT REFERENCES sh_sessions(id),
            UNIQUE(run_id, source_old_id)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS sh_archive_messages (
            archive_session_id TEXT NOT NULL REFERENCES sh_archive_sessions(id), ord INTEGER NOT NULL,
            role TEXT NOT NULL, text TEXT NOT NULL, redacted INTEGER NOT NULL CHECK(redacted IN (0,1)),
            PRIMARY KEY(archive_session_id, ord)
          )`;
          yield* sql`CREATE TRIGGER IF NOT EXISTS sh_archive_messages_readonly_update
            BEFORE UPDATE ON sh_archive_messages BEGIN SELECT RAISE(ABORT, 'archive is read-only'); END`;
          yield* sql`CREATE TRIGGER IF NOT EXISTS sh_archive_messages_readonly_delete
            BEFORE DELETE ON sh_archive_messages BEGIN SELECT RAISE(ABORT, 'archive is read-only'); END`;
          yield* sql`INSERT INTO sh_migrations(version) VALUES (26)`;
        }
        const integrity = yield* sql<{ integrity_check: string }>`PRAGMA integrity_check`;
        const foreignKeys = yield* sql`PRAGMA foreign_key_check`;
        if (
          integrity.length !== 1 ||
          integrity[0]?.integrity_check !== "ok" ||
          foreignKeys.length
        ) {
          return yield* new SemanggiMigrationError({
            message: "Semanggi database integrity check failed.",
          });
        }
      }),
    );
  }),
);

export const layerFromPath = (filename: string) =>
  Layer.provideMerge(setup, NodeSqliteClient.layer({ filename }));
