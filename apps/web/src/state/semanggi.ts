import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const semanggiCatalog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "semanggi:catalog",
  tag: WS_METHODS.semanggiCatalog,
  staleTimeMs: 10_000,
  idleTtlMs: 5 * 60_000,
});

export const semanggiMutate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:mutate",
  tag: WS_METHODS.semanggiMutate,
});

export const semanggiSessionMove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:session-move",
  tag: WS_METHODS.semanggiSessionMove,
});

// Search and open-source are client-guarded RPCs, so they run as commands rather than query atoms.
export const semanggiSearch = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:search",
  tag: WS_METHODS.semanggiSearch,
});

export const semanggiOpenSource = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:open-source",
  tag: WS_METHODS.semanggiOpenSource,
});

export const semanggiContextSend = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:context-send",
  tag: WS_METHODS.semanggiContextSend,
});

export const semanggiContextLineage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:context-lineage",
  tag: WS_METHODS.semanggiContextLineage,
});

export const semanggiSourceAdmission = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:source-admission",
  tag: WS_METHODS.semanggiSourceAdmission,
});

// Client-guarded RPCs, so they run as commands.
export const semanggiBrainState = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:brain-state",
  tag: WS_METHODS.semanggiBrainState,
});

export const semanggiBrainCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:brain-command",
  tag: WS_METHODS.semanggiBrainCommand,
});

export const semanggiControl = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "semanggi:control",
  tag: WS_METHODS.semanggiControl,
});
