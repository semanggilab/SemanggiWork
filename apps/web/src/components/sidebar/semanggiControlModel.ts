import type { SemanggiControlResult } from "@t3tools/contracts";

export interface ControlPlan {
  readonly id: string;
  readonly state: string;
  readonly planRevision: number;
  readonly opHash: string;
  readonly summary: string;
  readonly requiresApproval: boolean;
  readonly expiresAt: number;
  readonly receipt: {
    readonly operation: string;
    readonly target: string;
    readonly changes: ReadonlyArray<string>;
    readonly revision: number | null;
  } | null;
}

export interface Capability {
  readonly domain: string;
  readonly status: "available" | "read_only" | "unavailable";
}

export type ControlView =
  | { readonly kind: "read"; readonly title: string; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "plan"; readonly plan: ControlPlan }
  | { readonly kind: "applied"; readonly plan: ControlPlan }
  | {
      readonly kind: "ambiguous";
      readonly message: string;
      readonly candidates: ReadonlyArray<{ readonly id: string; readonly label: string }>;
    }
  | { readonly kind: "notice"; readonly message: string };

const rowLine = (row: Record<string, unknown>) =>
  Object.entries(row)
    .filter(([, value]) => value !== null && typeof value !== "object")
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(" · ");

export const toView = (result: SemanggiControlResult): ControlView => {
  const data = (result.data ?? {}) as Record<string, unknown>;
  switch (result.kind) {
    case "read": {
      const rows = Array.isArray(data.rows) ? (data.rows as Record<string, unknown>[]) : [];
      return {
        kind: "read",
        title: result.summary ?? "Result",
        lines: rows.length ? rows.map(rowLine) : ["Nothing to show."],
      };
    }
    case "plan":
      return { kind: "plan", plan: data as unknown as ControlPlan };
    case "applied":
      return { kind: "applied", plan: data as unknown as ControlPlan };
    case "brain_proposal":
      return { kind: "plan", plan: data.plan as ControlPlan };
    case "ambiguous":
      return {
        kind: "ambiguous",
        message: `More than one ${String(data.field)} matches "${result.summary ?? ""}". Name the one you mean.`,
        candidates: (data.candidates as Array<{ id: string; label: string }>) ?? [],
      };
    case "not_found":
      return {
        kind: "notice",
        message: `No ${String(data.field)} named "${result.summary ?? ""}" was found.`,
      };
    case "unsupported":
      return {
        kind: "notice",
        message: `Not available yet: ${String(data.domain)} has no adapter in this build, so nothing was changed.`,
      };
    case "underspecified":
      return {
        kind: "notice",
        message:
          data.reason === "too_broad"
            ? "That request is too broad to change anything. Name the specific project, section or thread."
            : "I could not match that to an exact command. Try, for example: Show sections in Project A.",
      };
    default:
      return { kind: "notice", message: "Done." };
  }
};

export const controlFailureMessage = (reason: string | null) => {
  switch (reason) {
    case "conflict":
      return "The data changed since this was prepared. Run the command again to compare.";
    case "expired":
      return "This proposal expired. Run the command again.";
    case "hash_mismatch":
      return "The reviewed proposal no longer matches. Review it again.";
    case "approval_required":
      return "This change needs your approval first.";
    case "forbidden":
      return "Only the person who proposed this can approve or apply it.";
    case "capability_unavailable":
      return "That capability is not available yet.";
    case "scope_mismatch":
      return "This belongs to another environment.";
    default:
      return "Could not complete that command.";
  }
};

export const CAPABILITY_LABEL: Record<Capability["status"], string> = {
  available: "Available",
  read_only: "Read only",
  unavailable: "Not available yet",
};
