// @effect-diagnostics nodeBuiltinImport:off
// Compares native T3 lexical search, semantic search and production hybrid search on a labelled corpus.
// Runs only with SEMANGGI_QUALITY_WORKER, SEMANGGI_QUALITY_MODEL_DIR, SEMANGGI_QUALITY_MODEL_DIGEST,
// SEMANGGI_QUALITY_ORT and SEMANGGI_QUALITY_CORPUS; SEMANGGI_QUALITY_OUT receives the JSON summary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as NativeReceipts from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as Harness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as T3Sqlite from "../persistence/Sqlite.ts";
import * as Folders from "../project/ManagedProjectFolders.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as AdmissionPolicy from "./AdmissionPolicy.ts";
import * as Discovery from "./Discovery.ts";
import * as HybridSearch from "./HybridSearch.ts";
import * as IndexRunner from "./IndexRunner.ts";
import * as Lexical from "./LexicalSearch.ts";
import * as Refresh from "./RefreshProjection.ts";
import * as Ingestion from "./ReplayIngestion.ts";
import * as Inbox from "./ReplayInbox.ts";
import * as Semantic from "./SemanticSearch.ts";
import * as Storage from "./Storage.ts";
import * as Worker from "./VectorWorker.ts";

const env = process.env;
const configured =
  env.SEMANGGI_QUALITY_WORKER &&
  env.SEMANGGI_QUALITY_MODEL_DIR &&
  env.SEMANGGI_QUALITY_MODEL_DIGEST &&
  env.SEMANGGI_QUALITY_ORT &&
  env.SEMANGGI_QUALITY_CORPUS;

const instanceId = ProviderInstanceId.make("codex");
const decodeCommand = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2Command));
const provider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for deferred messages"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = T3Sqlite.layerMemory;
const nativeLayer = Layer.mergeAll(
  Harness.layerWithRegistry(
    { name: "semanggi-retrieval-quality" },
    ProviderRegistry.layerFromAdapters([provider]),
    { databaseLayer: database, runEffectWorker: false },
  ),
  NativeReceipts.layer.pipe(Layer.provide(database)),
  ProjectStore.layer.pipe(Layer.provide(database)),
  ThreadSearch.layer.pipe(Layer.provide(database)),
  Events.layer.pipe(Layer.provide(database)),
);

interface Corpus {
  readonly documents: ReadonlyArray<string>;
  readonly queries: ReadonlyArray<{
    readonly text: string;
    readonly relevantDocument: number;
    readonly language: "id" | "en";
  }>;
}

const score = (ranks: ReadonlyArray<number>) => ({
  recallAt10: +(ranks.filter((rank) => rank >= 0 && rank < 10).length / ranks.length).toFixed(3),
  mrr: +(
    ranks.reduce((sum, rank) => sum + (rank >= 0 && rank < 10 ? 1 / (rank + 1) : 0), 0) /
    ranks.length
  ).toFixed(3),
});

it.effect("compares native lexical, semantic and hybrid retrieval on the labelled corpus", () => {
  if (!configured) return Effect.void;
  const corpus: Corpus = JSON.parse(NodeFS.readFileSync(env.SEMANGGI_QUALITY_CORPUS!, "utf8"));
  const indexDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "semanggi-quality-"));
  const workerLayer = Worker.layer({
    executable: env.SEMANGGI_QUALITY_WORKER!,
    modelDir: env.SEMANGGI_QUALITY_MODEL_DIR!,
    indexDir,
    modelDigest: env.SEMANGGI_QUALITY_MODEL_DIGEST!,
    ortLibrary: env.SEMANGGI_QUALITY_ORT!,
    timeoutMs: 120_000,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, { PATH: env.PATH }),
        // oxlint-disable-next-line t3code/no-global-process-runtime -- host platform decides the worker binary for this integration run
        Layer.succeed(HostProcess.Platform, process.platform),
      ),
    ),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const receipts = yield* NativeReceipts.CommandReceiptStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const events = yield* Events.OrchestrationEventStore;
    const projectId = ProjectId.make("native-project");
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make("quality-project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-01-01T00:00:00Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Native",
        workspaceRoot: "/tmp/native-project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    });
    for (const [index, text] of corpus.documents.entries()) {
      yield* orchestrator.dispatch(
        yield* decodeCommand(
          JSON.stringify({
            type: "thread.create",
            commandId: `create-${index}`,
            threadId: `d${index}`,
            projectId: "native-project",
            title: `Thread ${index}`,
            modelSelection: { instanceId: "codex", model: "gpt-5.1-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      );
      yield* orchestrator.dispatch(
        yield* decodeCommand(
          JSON.stringify({
            type: "message.dispatch",
            commandId: `message-${index}`,
            threadId: `d${index}`,
            messageId: `m${index}`,
            text,
            attachments: [],
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      );
    }
    const native = Adapter.NativeAdapter.of({
      dispatch: orchestrator.dispatch,
      lookupCommand: receipts.getByCommandId,
      readThread: orchestrator.getThreadSnapshot,
      readHistory: orchestrator.getThreadHistoryPage,
      searchThreads: search.searchThreads,
      listReconciliationPage: () => Effect.die("Reconciliation is not used"),
      capabilities: {
        create: true,
        commandReceiptLookup: true,
        historyPagination: true,
        lexicalSearch: true,
        durableBridge: false,
      },
    });
    const folders = {
      isScratchProject: () => Effect.succeed(false),
    } as unknown as Folders.ManagedProjectFolders["Service"];
    const semanggi = Layer.mergeAll(
      Storage.layerFromPath(":memory:"),
      Layer.succeed(Adapter.NativeAdapter, native),
      Layer.succeed(Events.OrchestrationEventStore, events),
      Layer.succeed(Folders.ManagedProjectFolders, folders),
      workerLayer,
    );
    const summary = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let page = 0; page < 20; page++) {
        const result = yield* Ingestion.ingestNextPage({ environmentId: "env", limit: 200 });
        if (!result.hasMore) break;
      }
      yield* Discovery.resolveVerifiedPending("env");
      for (let i = 0; i < corpus.documents.length * 2; i++) yield* Refresh.refreshOne("env");
      yield* Inbox.markLiveIfIdle("env");
      const sessions = yield* sql<{
        session_id: string;
        project_id: string;
        thread_id: string;
      }>`SELECT s.id AS session_id,s.project_id,b.t3_thread_id AS thread_id FROM sh_sessions s JOIN sh_thread_bindings b ON b.session_id=s.id`;
      assert.equal(sessions.length, corpus.documents.length);
      yield* AdmissionPolicy.syncAutomatic("env");
      assert.equal(
        (yield* sql`SELECT 1 FROM sh_source_admissions WHERE state='allowed'`).length,
        corpus.documents.length,
      );
      let active = false;
      for (let round = 0; round < 12 && !active; round++) {
        const run = yield* IndexRunner.runOnce({
          environmentId: "env",
          generation: "quality",
          modelDigest: env.SEMANGGI_QUALITY_MODEL_DIGEST!,
          maxJobs: 32,
        });
        active = run.active;
      }
      assert.isTrue(active);
      const threadToDocument = (threadId: string) => Number(threadId.slice(1));
      const ranks = { lexical: [] as number[], semantic: [] as number[], hybrid: [] as number[] };
      const byLanguage: Record<string, typeof ranks> = {};
      for (const query of corpus.queries) {
        const scope = { environmentId: "env", projectId: null, query: query.text, limit: 10 };
        const lexical = (yield* Lexical.search(scope)).matches.map((m) =>
          threadToDocument(m.threadId),
        );
        const semantic = (yield* Semantic.search(scope)).matches.map((m) =>
          threadToDocument(m.threadId),
        );
        const hybrid = (yield* HybridSearch.search(scope)).matches.map((m) =>
          threadToDocument(m.threadId),
        );
        const target = query.relevantDocument;
        const group = (byLanguage[query.language] ??= { lexical: [], semantic: [], hybrid: [] });
        for (const [name, list] of [
          ["lexical", lexical],
          ["semantic", semantic],
          ["hybrid", hybrid],
        ] as const) {
          ranks[name].push(list.indexOf(target));
          group[name].push(list.indexOf(target));
        }
      }
      // Control: exact words from the document, to show native lexical search works when terms overlap.
      const control = { lexical: [] as number[], semantic: [] as number[], hybrid: [] as number[] };
      for (const [index, text] of corpus.documents.entries()) {
        const scope = {
          environmentId: "env",
          projectId: null,
          query: text.split(" ").slice(0, 4).join(" "),
          limit: 10,
        };
        const find = (matches: ReadonlyArray<{ readonly threadId: string }>) =>
          matches.map((m) => threadToDocument(m.threadId)).indexOf(index);
        control.lexical.push(find((yield* Lexical.search(scope)).matches));
        control.semantic.push(find((yield* Semantic.search(scope)).matches));
        control.hybrid.push(find((yield* HybridSearch.search(scope)).matches));
      }
      return {
        exactTermControl: {
          queries: corpus.documents.length,
          lexicalNativeT3: score(control.lexical),
          semantic: score(control.semantic),
          hybridProduction: score(control.hybrid),
        },
        documents: corpus.documents.length,
        queries: corpus.queries.length,
        lexicalNativeT3: score(ranks.lexical),
        semantic: score(ranks.semantic),
        hybridProduction: score(ranks.hybrid),
        byLanguage: Object.fromEntries(
          Object.entries(byLanguage).map(([language, group]) => [
            language,
            {
              lexicalNativeT3: score(group.lexical),
              semantic: score(group.semantic),
              hybridProduction: score(group.hybrid),
            },
          ]),
        ),
      };
    }).pipe(Effect.provide(semanggi));
    if (env.SEMANGGI_QUALITY_OUT)
      NodeFS.writeFileSync(env.SEMANGGI_QUALITY_OUT, JSON.stringify(summary, null, 1));
    assert.isAbove(summary.semantic.recallAt10, 0);
  }).pipe(
    Effect.provide(Layer.provideMerge(nativeLayer, database)),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(indexDir, { recursive: true, force: true }))),
  );
});
