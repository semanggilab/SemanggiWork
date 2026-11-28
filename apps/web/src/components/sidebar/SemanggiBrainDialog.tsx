import type {
  EnvironmentId,
  SemanggiBrainClass,
  SemanggiBrainCommandResult,
  SemanggiBrainStateResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { semanggiBrainCommand, semanggiBrainState } from "../../state/semanggi";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  BRAIN_CLASSES,
  DIFF_LABEL,
  addBrain,
  brainLabel,
  brainOptions,
  describeDecision,
  draftFromActive,
  failureMessage,
  bootstrapContent,
  bootstrapKeys,
  moveUp,
  removeBrain,
  type MapDraft,
} from "./semanggiBrainModel";

type Draft = NonNullable<SemanggiBrainCommandResult["draft"]>;

const reasonOf = (outcome: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (!AsyncResult.isFailure(outcome)) return null;
  const error: unknown = Cause.squash(outcome.cause);
  return typeof error === "object" && error !== null && "reason" in error
    ? String((error as { reason: unknown }).reason)
    : "unknown";
};

/** Routing mode, recent decisions, and reviewed edits of the Brain Map for one environment. */
export function SemanggiBrainDialog(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<SemanggiBrainStateResult | null>(null);
  const [draft, setDraft] = useState<MapDraft | null>(null);
  const [boot, setBoot] = useState<Record<SemanggiBrainClass, string> | null>(null);
  const [review, setReview] = useState<Draft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const read = useAtomCommand(semanggiBrainState, { reportFailure: false });
  const command = useAtomCommand(semanggiBrainCommand, { reportFailure: false });
  const load = () =>
    void read({ environmentId, input: { environmentId } }).then((outcome) => {
      if (AsyncResult.isSuccess(outcome)) {
        setState(outcome.value);
        setDraft((current) => current ?? draftFromActive(outcome.value.map));
        setBoot((current) => current ?? bootstrapKeys(outcome.value.bootstrap));
      } else setNotice("Could not load Brain settings.");
    });
  const run = (input: object, onDone: (value: SemanggiBrainCommandResult) => void) =>
    void command({ environmentId, input: { environmentId, ...input } }).then((outcome) => {
      if (AsyncResult.isSuccess(outcome)) {
        setNotice(null);
        onDone(outcome.value);
        load();
      } else setNotice(failureMessage(reasonOf(outcome)));
    });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the routing mode once so the composer label is accurate
  useEffect(load, []);
  const options = state ? brainOptions(state.registry) : [];
  const activeMap = state?.map ?? null;
  const parentRevision = activeMap?.parentRevision ?? null;
  const bootDirty =
    state !== null &&
    boot !== null &&
    JSON.stringify(boot) !== JSON.stringify(bootstrapKeys(state.bootstrap));
  const dirty =
    state !== null &&
    draft !== null &&
    JSON.stringify(draft) !== JSON.stringify(draftFromActive(state.map));
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        aria-label="Brain settings"
        onClick={() => {
          setOpen(true);
          setNotice(null);
          setReview(null);
          setDraft(null);
          setBoot(null);
          load();
        }}
      >
        Brain{state ? ` · ${state.mode === "auto" ? "Auto" : "Manual"}` : ""}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Brain</DialogTitle>
            <DialogDescription>
              Manual keeps the model you pick in the thread. Auto chooses from the Brain Map for
              context sends only. Approving Brain settings does not approve tool actions; those stay
              in the thread.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {notice ? <p role="alert">{notice}</p> : null}
            {state ? (
              <>
                <fieldset>
                  <legend>Routing mode</legend>
                  {(["manual", "auto"] as const).map((mode) => (
                    <label key={mode}>
                      <input
                        type="radio"
                        name="brain-mode"
                        checked={state.mode === mode}
                        onChange={() =>
                          run(
                            {
                              type: "settings",
                              mode,
                              allowUnknownQuota: state.allowUnknownQuota,
                            },
                            () => undefined,
                          )
                        }
                      />
                      {mode === "manual" ? "Manual" : "Auto"}
                    </label>
                  ))}
                  <label>
                    <input
                      type="checkbox"
                      checked={state.allowUnknownQuota}
                      onChange={(event) =>
                        run(
                          {
                            type: "settings",
                            mode: state.mode,
                            allowUnknownQuota: event.currentTarget.checked,
                          },
                          () => undefined,
                        )
                      }
                    />
                    Allow models whose quota is unknown
                  </label>
                  <p>
                    Auto covers: {state.managedPaths.join(", ")}. Still native/manual:{" "}
                    {state.nativeOnlyPaths.join(", ")}.
                  </p>
                </fieldset>

                <section aria-label="Recent routing decisions">
                  <h3>Recent decisions</h3>
                  {state.decisions.length === 0 ? (
                    <p>No routing decisions yet.</p>
                  ) : (
                    <ul>
                      {state.decisions.map((decision) => (
                        <li key={decision.id}>{describeDecision(decision)}</li>
                      ))}
                    </ul>
                  )}
                </section>

                <section aria-label="Brain Map">
                  <h3>
                    Brain Map{state.map ? ` · revision ${state.map.revision}` : " · none yet"}
                  </h3>
                  {draft
                    ? BRAIN_CLASSES.map((cls: SemanggiBrainClass) => (
                        <div key={cls}>
                          <h4>{cls}</h4>
                          <ol aria-label={`${cls} brains`}>
                            {draft[cls].map((brain, index) => (
                              <li key={`${brain.instanceRef}|${brain.model}|${brain.effort}`}>
                                {brainLabel(state.registry, brain)}
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  aria-label={`Move ${brain.model} up in ${cls}`}
                                  onClick={() => setDraft(moveUp(draft, cls, index))}
                                >
                                  Up
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  aria-label={`Remove ${brain.model} from ${cls}`}
                                  onClick={() => setDraft(removeBrain(draft, cls, index))}
                                >
                                  Remove
                                </Button>
                              </li>
                            ))}
                          </ol>
                          <select
                            aria-label={`Add to ${cls}`}
                            value=""
                            onChange={(event) => {
                              const option = options.find(
                                (o) => o.key === event.currentTarget.value,
                              );
                              if (option)
                                setDraft(addBrain(draft, cls, { ...option.brain, class: cls }));
                            }}
                          >
                            <option value="">Add a configured model</option>
                            {options.map((option) => (
                              <option key={option.key} value={option.key}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      ))
                    : null}
                  {review ? (
                    <div role="region" aria-label="Review">
                      <h4>Review changes</h4>
                      <ul>
                        {review.diff.map((entry) => (
                          <li
                            key={`${entry.op}|${entry.class}|${entry.brain.model}|${entry.brain.effort}`}
                          >
                            {DIFF_LABEL[entry.op]} · {entry.class} ·{" "}
                            {brainLabel(state.registry, entry.brain)}
                          </li>
                        ))}
                      </ul>
                      <p>
                        Based on revision {review.baseRevision}. Expires at{" "}
                        {new Date(review.expiresAt).toLocaleTimeString()}.
                      </p>
                    </div>
                  ) : null}
                </section>

                <section aria-label="Bootstrap fallback">
                  <h3>
                    Bootstrap fallback
                    {state.bootstrap ? ` · revision ${state.bootstrap.revision}` : " · none yet"}
                  </h3>
                  <p>Used only when the Brain Map is invalid. One model per class.</p>
                  {boot
                    ? BRAIN_CLASSES.map((cls: SemanggiBrainClass) => (
                        <label key={cls}>
                          {cls}
                          <select
                            aria-label={`Bootstrap ${cls}`}
                            value={boot[cls]}
                            onChange={(event) => {
                              const value = event.currentTarget.value;
                              setBoot({ ...boot, [cls]: value });
                            }}
                          >
                            <option value="">None</option>
                            {options.map((option) => (
                              <option key={option.key} value={option.key}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      ))
                    : null}
                  <Button
                    size="xs"
                    disabled={!bootDirty}
                    onClick={() =>
                      boot &&
                      run(
                        {
                          type: "draft",
                          draftId: randomUUID(),
                          kind: "bootstrap",
                          content: bootstrapContent(boot, options),
                        },
                        (value) => setReview(value.draft ?? null),
                      )
                    }
                  >
                    Review bootstrap changes
                  </Button>
                </section>
              </>
            ) : (
              <p>Loading Brain settings…</p>
            )}
          </DialogPanel>
          <DialogFooter>
            {activeMap && parentRevision ? (
              <Button
                variant="ghost"
                onClick={() =>
                  run(
                    {
                      type: "rollback",
                      kind: "map",
                      toRevision: parentRevision,
                      expectedActive: activeMap.revision,
                    },
                    () => {
                      setDraft(null);
                      setReview(null);
                    },
                  )
                }
              >
                Roll back to revision {parentRevision}
              </Button>
            ) : null}
            {review ? (
              <Button
                onClick={() =>
                  run(
                    { type: "apply", draftId: review.draftId, expectedHash: review.contentHash },
                    () => {
                      setReview(null);
                      setDraft(null);
                      setBoot(null);
                    },
                  )
                }
              >
                Apply
              </Button>
            ) : (
              <Button
                disabled={!dirty}
                onClick={() =>
                  draft &&
                  run(
                    { type: "draft", draftId: randomUUID(), kind: "map", content: draft },
                    (value) => setReview(value.draft ?? null),
                  )
                }
              >
                Review changes
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
