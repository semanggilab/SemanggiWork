import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SemanggiControlDialog } from "./SemanggiControlDialog";

const environmentId = EnvironmentId.make("env");
const runCommand = vi.hoisted(() => vi.fn());

vi.mock("../../state/semanggi", () => ({ semanggiControl: "control" }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => runCommand }));

const plan = (state: string) => ({
  id: "p1",
  state,
  planRevision: 1,
  opHash: "hash",
  summary: "Apply Brain Map draft from 1 evidence item(s)",
  requiresApproval: true,
  expiresAt: 1,
  receipt: null,
});
const capabilities = [
  { domain: "project", status: "available" },
  { domain: "workflow", status: "unavailable" },
];
// Unstyled test layout leaves the footer under the dialog's inert guard; activate buttons through the DOM.
const press = (button: { element: () => Element }) => (button.element() as HTMLElement).click();

describe("SemanggiControlDialog", () => {
  it("shows capabilities honestly, asks to choose on ambiguity, and refuses unsupported domains", async () => {
    runCommand.mockReset();
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plans", data: { plans: [], capabilities } }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({
        kind: "ambiguous",
        summary: "Riset",
        data: {
          field: "section",
          candidates: [
            { id: "s1", label: "A / Riset" },
            { id: "s2", label: "A / Draft / Riset" },
          ],
        },
      }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({
        kind: "unsupported",
        summary: "workflow",
        data: { code: "CAPABILITY_UNAVAILABLE", domain: "workflow" },
      }),
    );
    await using screen = await render(
      <SemanggiControlDialog environmentId={environmentId} currentSessionId="t1" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Control commands" }));
    await expect.element(screen.getByText("workflow: Not available yet")).toBeVisible();
    await userEvent.type(
      screen.getByRole("textbox", { name: "Command" }),
      "Pindahkan thread ini ke Section Riset{Enter}",
    );
    await expect.element(screen.getByText("A / Draft / Riset")).toBeVisible();
    expect(runCommand.mock.calls[1]![0].input).toEqual({
      environmentId,
      type: "interpret",
      utterance: "Pindahkan thread ini ke Section Riset",
      currentSessionId: "t1",
    });
    await userEvent.clear(screen.getByRole("textbox", { name: "Command" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Command" }), "show workflows{Enter}");
    await expect
      .element(screen.getByText("Not available yet: workflow has no adapter", { exact: false }))
      .toBeVisible();
  });

  it("binds approve to the reviewed hash and revision, then applies with an apply key", async () => {
    runCommand.mockReset();
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plans", data: { plans: [], capabilities } }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plan", summary: "s", data: plan("PROPOSED") }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plan", summary: "s", data: plan("APPROVED") }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({
        kind: "applied",
        summary: "s",
        data: {
          ...plan("APPLIED"),
          receipt: {
            operation: "brain.apply",
            target: "brain:map",
            changes: ["active map revision 1"],
            revision: 1,
          },
        },
      }),
    );
    await using screen = await render(<SemanggiControlDialog environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("button", { name: "Control commands" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Command" }),
      "tampilkan brain{Enter}",
    );
    await expect.element(screen.getByText("needs your approval", { exact: false })).toBeVisible();
    press(screen.getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(3));
    expect(runCommand.mock.calls[2]![0].input).toEqual({
      environmentId,
      type: "approve",
      planId: "p1",
      expectedHash: "hash",
      expectedPlanRevision: 1,
    });
    await expect.element(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
    press(screen.getByRole("button", { name: "Apply" }));
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(4));
    expect(runCommand.mock.calls[3]![0].input).toEqual(
      expect.objectContaining({ type: "apply", planId: "p1" }),
    );
    await expect.element(screen.getByText("Receipt: brain:map", { exact: false })).toBeVisible();
  });

  it("lists proposals created elsewhere so they can be approved from the dialog", async () => {
    runCommand.mockReset();
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plans", data: { plans: [plan("PROPOSED")], capabilities } }),
    );
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plan", summary: "s", data: plan("APPROVED") }),
    );
    await using screen = await render(<SemanggiControlDialog environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("button", { name: "Control commands" }));
    await expect.element(screen.getByText("Pending proposals")).toBeVisible();
    press(screen.getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2));
    expect(runCommand.mock.calls[1]![0].input).toEqual({
      environmentId,
      type: "approve",
      planId: "p1",
      expectedHash: "hash",
      expectedPlanRevision: 1,
    });
  });

  it("explains a stale approval instead of failing silently", async () => {
    runCommand.mockReset();
    runCommand.mockResolvedValueOnce(
      AsyncResult.success({ kind: "plans", data: { plans: [], capabilities } }),
    );
    runCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.fail({ reason: "hash_mismatch" })));
    await using screen = await render(<SemanggiControlDialog environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("button", { name: "Control commands" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Command" }), "x{Enter}");
    await expect
      .element(screen.getByText("The reviewed proposal no longer matches. Review it again."))
      .toBeVisible();
  });
});
