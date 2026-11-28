import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ThreadId,
  type EnvironmentId,
  type SemanggiContextLineageResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { semanggiContextLineage, semanggiContextSend } from "../../state/semanggi";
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

export interface ContextSibling {
  readonly sessionId: string;
  readonly threadId: string;
}

function SiblingOption(props: { environmentId: EnvironmentId; sibling: ContextSibling }) {
  const thread = useThreadShell(
    scopeThreadRef(props.environmentId, ThreadId.make(props.sibling.threadId)),
  );
  return <option value={props.sibling.sessionId}>{thread?.title ?? "Untitled thread"}</option>;
}

const STATE_LABEL = {
  ACCEPTED: "Sent",
  DISPATCHED: "Sending",
  NEEDS_RECONCILIATION: "Outcome unknown; later context sends are held until it resolves",
} as const;

/** Sends allowed content from another Session in the same Project as labelled handoff context. */
export function SemanggiContextDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly targetSessionId: string;
  readonly siblings: ReadonlyArray<ContextSibling>;
}) {
  const { environmentId, projectId, targetSessionId, siblings } = props;
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState("");
  const [request, setRequest] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [lineage, setLineage] = useState<SemanggiContextLineageResult["dispatches"]>([]);
  const send = useAtomCommand(semanggiContextSend, { reportFailure: false });
  const readLineage = useAtomCommand(semanggiContextLineage, { reportFailure: false });
  const refreshLineage = () =>
    void readLineage({
      environmentId,
      input: { environmentId, sessionId: targetSessionId },
    }).then((outcome) => {
      if (AsyncResult.isSuccess(outcome)) setLineage(outcome.value.dispatches);
    });
  if (siblings.length === 0) return null;
  const ready = source !== "" && request.trim() !== "";
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        aria-label="Send context from another thread"
        onClick={() => {
          setOpen(true);
          setNotice(null);
          refreshLineage();
        }}
      >
        Context
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Send context</DialogTitle>
            <DialogDescription>
              Adds allowed messages from another thread in this Project as a labelled handoff. It is
              not a native resume.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <select
              aria-label="Context source thread"
              value={source}
              onChange={(event) => setSource(event.currentTarget.value)}
            >
              <option value="">Choose a thread</option>
              {siblings.map((sibling) => (
                <SiblingOption
                  key={sibling.sessionId}
                  environmentId={environmentId}
                  sibling={sibling}
                />
              ))}
            </select>
            <textarea
              aria-label="Message"
              value={request}
              onChange={(event) => setRequest(event.currentTarget.value)}
            />
            {notice ? <p role="status">{notice}</p> : null}
            {lineage.length > 0 ? (
              <ul aria-label="Context sends">
                {lineage.map((item) => (
                  <li key={item.snapshotId}>
                    {item.mode === "portable" ? "Portable handoff" : "Native"} ·{" "}
                    {STATE_LABEL[item.state]}
                  </li>
                ))}
              </ul>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              disabled={!ready}
              onClick={() =>
                void send({
                  environmentId,
                  input: {
                    environmentId,
                    projectId,
                    targetSessionId,
                    sourceSessionId: source,
                    request: request.trim(),
                    messageId: randomUUID(),
                    mode: "portable",
                  },
                }).then((outcome) => {
                  if (AsyncResult.isSuccess(outcome)) {
                    setRequest("");
                    setNotice(STATE_LABEL[outcome.value.state]);
                  } else {
                    setNotice(
                      "Could not send context. Check that the source has allowed messages.",
                    );
                  }
                  refreshLineage();
                })
              }
            >
              Send
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
