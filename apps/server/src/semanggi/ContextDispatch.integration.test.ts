import { assert, it } from "@effect/vitest";
import {
  EventId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import * as Service from "./NativeIntegrationService.ts";
import * as Adapter from "./NativeAdapter.ts";
import * as Refresh from "./RefreshProjection.ts";
import * as Ingestion from "./ReplayIngestion.ts";
import * as Storage from "./Storage.ts";
import * as BrainRegistry from "./BrainRegistry.ts";
import * as Routing from "./Routing.ts";
import type { ServerProvider } from "@t3tools/contracts";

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
    { name: "semanggi-context-dispatch" },
    ProviderRegistry.layerFromAdapters([provider]),
    { databaseLayer: database, runEffectWorker: false },
  ),
  NativeReceipts.layer.pipe(Layer.provide(database)),
  ProjectStore.layer.pipe(Layer.provide(database)),
  ThreadSearch.layer.pipe(Layer.provide(database)),
  Events.layer.pipe(Layer.provide(database)),
);

const createThread = (id: string) =>
  `{"type":"thread.create","commandId":"create-${id}","threadId":"${id}","projectId":"native-project","title":"${id}","modelSelection":{"instanceId":"codex","model":"gpt-5.1-codex"},"runtimeMode":"full-access","interactionMode":"default","branch":null,"worktreePath":null,"createdBy":"user","creationSource":"web"}`;

it.effect(
  "dispatches handoff context once through the real orchestrator and records accepted lineage",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const receipts = yield* NativeReceipts.CommandReceiptStoreV2;
      const events = yield* Events.OrchestrationEventStore;
      const projectId = ProjectId.make("native-project");
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make("context-project"),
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
      for (const id of ["src", "dst"])
        yield* orchestrator.dispatch(yield* decodeCommand(createThread(id)));
      yield* orchestrator.dispatch(
        yield* decodeCommand(
          '{"type":"message.dispatch","commandId":"msg-src-command","threadId":"src","messageId":"msg-src","text":"we chose option B","attachments":[],"dispatchMode":{"type":"defer_start"},"createdBy":"user","creationSource":"web"}',
        ),
      );
      const native = Adapter.NativeAdapter.of({
        dispatch: orchestrator.dispatch,
        lookupCommand: receipts.getByCommandId,
        readThread: orchestrator.getThreadSnapshot,
        readHistory: orchestrator.getThreadHistoryPage,
        searchThreads: () => Effect.die("Search is not used"),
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
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Service.NativeIntegrationService;
        yield* Ingestion.ingestNextPage({ environmentId: "env", limit: 100 });
        for (let i = 0; i < 4; i++) yield* Refresh.refreshOne("env");
        const sessions = yield* sql<{
          session_id: string;
          project_id: string;
          thread_id: string;
        }>`SELECT s.id AS session_id,s.project_id,b.t3_thread_id AS thread_id FROM sh_sessions s JOIN sh_thread_bindings b ON b.session_id=s.id ORDER BY b.t3_thread_id`;
        const src = sessions.find((row) => row.thread_id === "src")!;
        const dst = sessions.find((row) => row.thread_id === "dst")!;
        assert.isDefined(src);
        assert.isDefined(dst);
        // Both threads were discovered into one Semanggi Project; the pipeline refuses cross-Project sources.
        assert.equal(src.project_id, dst.project_id);
        const send = (messageId: string) =>
          service
            .sendWithContextPublic("env", {
              environmentId: "env",
              projectId: src.project_id,
              targetSessionId: dst.session_id,
              sourceSessionId: src.session_id,
              request: "continue the task",
              messageId,
              mode: "portable",
            })
            .pipe(Effect.result);
        // Nothing is admitted until the automatic policy runs (the same step the ingestion tick performs).
        assert.equal((yield* send("msg-before-policy"))._tag, "Failure");
        yield* service.indexOnce("env");
        const sent = yield* send("msg-dst");
        assert.equal(sent._tag, "Success");
        if (sent._tag === "Success") {
          assert.equal(sent.success.state, "ACCEPTED");
          assert.isFalse(sent.success.replayed);
        }
        const lineage = yield* service.contextLineagePublic("env", {
          environmentId: "env",
          sessionId: dst.session_id,
        });
        assert.deepEqual(
          lineage.dispatches.map(({ mode, state }) => [mode, state]),
          [["portable", "ACCEPTED"]],
        );
        const receipt = yield* receipts.getByCommandId(lineage.dispatches[0]!.commandId as never);
        assert.isTrue(Option.isSome(receipt));
        // Revoking the source thread stops further sends; allowing it again restores them.
        yield* service.setThreadAdmissionPublic("env", {
          environmentId: "env",
          sessionId: src.session_id,
          state: "excluded",
        });
        yield* service.indexOnce("env");
        assert.equal((yield* send("msg-after-revoke"))._tag, "Failure");
        yield* service.setThreadAdmissionPublic("env", {
          environmentId: "env",
          sessionId: src.session_id,
          state: "allowed",
        });
        assert.equal((yield* send("msg-after-allow"))._tag, "Success");

        // AT-08: every managed path is admitted and audited, Manual keeps the native choice, and
        // Auto either dispatches the selected Brain or rejects without dispatching anything.
        const routes = yield* sql<{
          id: string;
          path: string;
          mode: string;
          outcome: string;
        }>`SELECT id,path,mode,outcome FROM sh_route_decisions ORDER BY created_at,id`;
        assert.deepEqual(
          [...new Set(routes.map((row) => row.path))].sort(),
          [...Routing.MANAGED_DISPATCH_PATHS].sort(),
        );
        assert.isTrue(routes.every((row) => row.mode === "manual" && row.outcome === "MANUAL"));
        const providers = [
          {
            instanceId,
            driver: "codex",
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-25T00:00:00.000Z",
            models: [
              {
                slug: "gpt-5.1-codex",
                name: "codex",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "low", label: "low" }],
                    },
                  ],
                },
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ] as unknown as ReadonlyArray<ServerProvider>;
        const brain = {
          instanceRef: BrainRegistry.instanceRefFor(instanceId),
          model: "gpt-5.1-codex",
          effort: "low",
          class: "low",
        } as const;
        const command = (raw: object) =>
          service.brainCommandPublic("env", "tester", providers, raw);
        const draft = yield* command({
          type: "draft",
          environmentId: "env",
          draftId: "draft-1",
          kind: "map",
          content: { low: [brain], medium: [], high: [] },
        });
        yield* command({
          type: "apply",
          environmentId: "env",
          draftId: "draft-1",
          expectedHash: draft.draft!.contentHash,
        });
        yield* command({
          type: "settings",
          environmentId: "env",
          mode: "auto",
          allowUnknownQuota: true,
        });
        const dispatchesBefore = (yield* service.contextLineagePublic("env", {
          environmentId: "env",
          sessionId: dst.session_id,
        })).dispatches.length;
        const rejected = yield* service
          .sendWithContextPublic(
            "env",
            {
              environmentId: "env",
              projectId: src.project_id,
              targetSessionId: dst.session_id,
              sourceSessionId: src.session_id,
              request: "again",
              messageId: "msg-auto-none",
              mode: "portable",
            },
            [],
          )
          .pipe(Effect.result);
        assert.equal(rejected._tag, "Failure");
        const chosen = yield* service
          .sendWithContextPublic(
            "env",
            {
              environmentId: "env",
              projectId: src.project_id,
              targetSessionId: dst.session_id,
              sourceSessionId: src.session_id,
              request: "again",
              messageId: "msg-auto",
              mode: "portable",
            },
            providers,
          )
          .pipe(Effect.result);
        assert.equal(chosen._tag, "Success");
        assert.equal(
          (yield* service.contextLineagePublic("env", {
            environmentId: "env",
            sessionId: dst.session_id,
          })).dispatches.length,
          dispatchesBefore + 1,
        );
        const auto = yield* sql<{
          id: string;
          outcome: string;
          model_slug: string | null;
          map_revision: number | null;
        }>`SELECT id,outcome,model_slug,map_revision FROM sh_route_decisions WHERE mode='auto' ORDER BY id`;
        assert.deepEqual(
          auto.map((row) => [row.id, row.outcome, row.model_slug, row.map_revision]),
          [
            ["rd_msg-auto", "SELECTED", "gpt-5.1-codex", 1],
            ["rd_msg-auto-none", "REJECTED", null, 1],
          ],
        );
      }).pipe(Effect.provide(Layer.provideMerge(Service.layer, semanggi)));
      const projection = yield* orchestrator.getThreadProjection(ThreadId.make("dst"));
      const delivered = projection.messages.filter((message) => message.id === "msg-dst");
      assert.equal(delivered.length, 1);
      assert.include(delivered[0]!.text, "not a native resume");
      assert.include(delivered[0]!.text, "we chose option B");
      assert.include(delivered[0]!.text, "continue the task");
      assert.equal(
        (yield* orchestrator.getThreadProjection(ThreadId.make("src"))).messages.length,
        1,
      );
    }).pipe(Effect.provide(Layer.provideMerge(nativeLayer, database))),
);
