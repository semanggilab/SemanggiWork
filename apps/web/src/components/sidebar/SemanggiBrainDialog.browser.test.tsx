import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SemanggiBrainDialog } from "./SemanggiBrainDialog";

const environmentId = EnvironmentId.make("env");
const readState = vi.hoisted(() => vi.fn());
const runCommand = vi.hoisted(() => vi.fn());

vi.mock("../../state/semanggi", () => ({
  semanggiBrainState: "brainState",
  semanggiBrainCommand: "brainCommand",
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "brainState" ? readState : runCommand),
}));

const brain = { instanceRef: "inst_a", model: "small", effort: "low", class: "low" as const };
const baseState = (overrides: object = {}) => ({
  mode: "manual",
  allowUnknownQuota: true,
  registry: [
    {
      instanceRef: "inst_a",
      driver: "codex",
      model: "small",
      efforts: ["low", "high"],
      health: "ready",
      capability: "configured",
      quota: "unknown",
    },
  ],
  map: {
    revision: 2,
    parentRevision: 1,
    contentHash: "h2",
    content: { low: [], medium: [], high: [] },
  },
  bootstrap: null,
  managedPaths: ["context.send"],
  nativeOnlyPaths: ["scheduled.task"],
  decisions: [
    {
      id: "d1",
      sessionId: "s",
      path: "context.send",
      mode: "manual",
      outcome: "MANUAL",
      mapRevision: null,
      bootstrapUsed: false,
      model: null,
      effort: null,
      class: null,
      reason: "manual_native_default",
      createdAt: 1,
    },
  ],
  ...overrides,
});

// Unstyled test layout leaves the footer under the dialog's inert guard, so footer buttons are activated via the DOM.
const press = (button: { element: () => Element }) => (button.element() as HTMLElement).click();

const setup = (state: object) => {
  readState.mockReset();
  runCommand.mockReset();
  readState.mockResolvedValue(AsyncResult.success(state));
};

describe("SemanggiBrainDialog", () => {
  it("keeps Manual explicit and walks a draft through review and apply", async () => {
    setup(baseState());
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({
        draft: {
          draftId: "dr",
          baseRevision: 2,
          contentHash: "hash-1",
          expiresAt: Date.UTC(2026, 10, 25, 12, 0, 0),
          diff: [{ op: "added", class: "low", brain, to: 0 }],
        },
      }),
    );
    runCommand.mockResolvedValueOnce(AsyncResult.success({ revision: 3 }));
    await using screen = await render(<SemanggiBrainDialog environmentId={environmentId} />);
    // The composer control states the mode before it is opened.
    await expect.element(screen.getByText("Brain · Manual")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Brain settings" }));
    await expect.element(screen.getByText("Manual · your model choice was kept")).toBeVisible();
    await expect.element(screen.getByRole("radio", { name: "Manual" })).toBeChecked();
    await expect
      .element(
        screen.getByText("Approving Brain settings does not approve tool actions", {
          exact: false,
        }),
      )
      .toBeVisible();

    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Add to low" }),
      "inst_a|small|low",
    );
    press(screen.getByRole("button", { name: "Review changes" }));
    await expect.element(screen.getByText("Add · low · small · low (codex)")).toBeVisible();
    expect(runCommand.mock.calls[0]![0].input).toEqual(
      expect.objectContaining({
        type: "draft",
        kind: "map",
        content: { low: [brain], medium: [], high: [] },
      }),
    );
    press(screen.getByRole("button", { name: "Apply" }));
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2));
    expect(runCommand.mock.calls[1]![0].input).toEqual(
      expect.objectContaining({ type: "apply", draftId: "dr", expectedHash: "hash-1" }),
    );
  });

  it("explains a conflict and a blocked Auto switch instead of failing silently", async () => {
    setup(baseState());
    runCommand.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail({ reason: "coverage_incomplete" })),
    );
    await using screen = await render(<SemanggiBrainDialog environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("button", { name: "Brain settings" }));
    await userEvent.click(screen.getByRole("radio", { name: "Auto" }));
    await expect
      .element(screen.getByText("Auto stays off until every managed dispatch path is covered."))
      .toBeVisible();
    expect(screen.getByRole("radio", { name: "Manual" }).element()).toHaveProperty("checked", true);

    runCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.fail({ reason: "conflict" })));
    press(screen.getByRole("button", { name: "Roll back to revision 1" }));
    await expect
      .element(screen.getByText("Brain settings changed since this review. Review again."))
      .toBeVisible();
  });

  it("drafts a Bootstrap fallback with one model per class", async () => {
    setup(baseState());
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({
        draft: { draftId: "b", baseRevision: 0, contentHash: "hb", expiresAt: 1, diff: [] },
      }),
    );
    await using screen = await render(<SemanggiBrainDialog environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("button", { name: "Brain settings" }));
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Bootstrap high" }),
      "inst_a|small|high",
    );
    press(screen.getByRole("button", { name: "Review bootstrap changes" }));
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1));
    expect(runCommand.mock.calls[0]![0].input).toEqual(
      expect.objectContaining({
        type: "draft",
        kind: "bootstrap",
        content: {
          low: null,
          medium: null,
          high: { instanceRef: "inst_a", model: "small", effort: "high", class: "high" },
        },
      }),
    );
  });
});
