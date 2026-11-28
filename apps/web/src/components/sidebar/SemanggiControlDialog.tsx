import type { EnvironmentId, SemanggiControlResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { semanggiControl } from "../../state/semanggi";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SidebarInput } from "../ui/sidebar";
import {
  CAPABILITY_LABEL,
  controlFailureMessage,
  toView,
  type Capability,
  type ControlPlan,
  type ControlView,
} from "./semanggiControlModel";

const reasonOf = (outcome: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (!AsyncResult.isFailure(outcome)) return null;
  const error: unknown = Cause.squash(outcome.cause);
  return typeof error === "object" && error !== null && "reason" in error
    ? String((error as { reason: unknown }).reason)
    : "unknown";
};

/** Typed commands for projects, sections and threads, with review before anything that needs approval. */
export function SemanggiControlDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly currentSessionId?: string | undefined;
}) {
  const { environmentId, currentSessionId } = props;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [view, setView] = useState<ControlView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<ReadonlyArray<Capability>>([]);
  const [pending, setPending] = useState<ReadonlyArray<ControlPlan>>([]);
  const command = useAtomCommand(semanggiControl, { reportFailure: false });
  const run = (input: object, onDone: (result: SemanggiControlResult) => void) =>
    void command({ environmentId, input: { environmentId, ...input } }).then((outcome) => {
      if (AsyncResult.isSuccess(outcome)) {
        setNotice(null);
        onDone(outcome.value);
      } else setNotice(controlFailureMessage(reasonOf(outcome)));
    });
  const showCapabilities = () =>
    run({ type: "plans" }, (result) => {
      const data = (result.data ?? {}) as { capabilities?: Capability[]; plans?: ControlPlan[] };
      setCapabilities(data.capabilities ?? []);
      setPending(
        (data.plans ?? []).filter((p) => p.state === "PROPOSED" || p.state === "APPROVED"),
      );
    });
  const submit = () => {
    const utterance = text.trim();
    if (!utterance) return;
    run(
      { type: "interpret", utterance, ...(currentSessionId ? { currentSessionId } : {}) },
      (result) => setView(toView(result)),
    );
  };
  const decide = (plan: ControlPlan) => {
    if (plan.state === "PROPOSED" && plan.requiresApproval)
      return (
        <div className="flex gap-2">
          <Button
            size="xs"
            onClick={() =>
              run(
                {
                  type: "approve",
                  planId: plan.id,
                  expectedHash: plan.opHash,
                  expectedPlanRevision: plan.planRevision,
                },
                (result) => setView(toView(result)),
              )
            }
          >
            Approve
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => run({ type: "reject", planId: plan.id }, (r) => setView(toView(r)))}
          >
            Reject
          </Button>
        </div>
      );
    if (plan.state === "APPROVED")
      return (
        <Button
          size="xs"
          onClick={() =>
            run({ type: "apply", planId: plan.id, applyKey: randomUUID() }, (r) =>
              setView(toView(r)),
            )
          }
        >
          Apply
        </Button>
      );
    return null;
  };
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        aria-label="Control commands"
        onClick={() => {
          setOpen(true);
          setNotice(null);
          setView(null);
          showCapabilities();
        }}
      >
        Commands
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Commands</DialogTitle>
            <DialogDescription>
              Exact commands run without a model. Anything that changes the Brain is shown for
              review first. Approving here never approves tool actions in a thread.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <SidebarInput
                aria-label="Command"
                placeholder="Show sections in Project A"
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            </form>
            {notice ? <p role="alert">{notice}</p> : null}
            {view?.kind === "read" ? (
              <section aria-label="Result">
                <h3>{view.title}</h3>
                <ul>
                  {view.lines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </section>
            ) : null}
            {view?.kind === "notice" ? <p role="status">{view.message}</p> : null}
            {view?.kind === "ambiguous" ? (
              <section aria-label="Choose one">
                <p role="status">{view.message}</p>
                <ul>
                  {view.candidates.map((candidate) => (
                    <li key={candidate.id}>{candidate.label}</li>
                  ))}
                </ul>
              </section>
            ) : null}
            {view?.kind === "plan" || view?.kind === "applied" ? (
              <section aria-label="Proposal">
                <h3>{view.plan.summary}</h3>
                <p>
                  Status: {view.plan.state}
                  {view.plan.requiresApproval ? " · needs your approval" : ""}
                </p>
                {view.plan.receipt ? (
                  <p>
                    Receipt: {view.plan.receipt.target} · {view.plan.receipt.changes.join("; ")}
                    {view.plan.receipt.revision === null
                      ? ""
                      : ` · revision ${view.plan.receipt.revision}`}
                  </p>
                ) : null}
                {decide(view.plan)}
              </section>
            ) : null}
            {pending.length ? (
              <section aria-label="Pending proposals">
                <h3>Pending proposals</h3>
                {pending.map((plan) => (
                  <div key={plan.id}>
                    <p>
                      {plan.summary} · {plan.state}
                    </p>
                    {decide(plan)}
                  </div>
                ))}
              </section>
            ) : null}
            {capabilities.length ? (
              <section aria-label="Capabilities">
                <h3>Capabilities</h3>
                <ul>
                  {capabilities.map((capability) => (
                    <li key={capability.domain}>
                      {capability.domain}: {CAPABILITY_LABEL[capability.status]}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
