// GENERATED from semanggi-core contracts/protocol-v1.json by tools/gen_ts_contract.py. DO NOT EDIT.
export const CORE_PROTOCOL_VERSIONS = [1] as const;
export const CORE_METHODS = [
  "hello",
  "capabilities",
  "job.submit",
  "job.status",
  "job.events",
  "job.cancel",
  "job.reconcile",
  "placement.decide",
  "worker.list",
  "worker.run",
  "job.delete",
  "credential.lease",
  "credential.revoke",
  "egress.check",
  "core.metrics",
] as const;
export const CORE_CAPABILITIES = [
  "job.echo",
  "job.sleep",
  "job.cancel",
  "job.events",
  "job.reconcile",
  "placement.decide",
  "worker.list",
  "worker.run",
  "job.delete",
  "credential.lease",
  "credential.revoke",
  "egress.check",
  "core.metrics",
] as const;
const CORE_ERROR_CODES = [
  "unauthenticated",
  "version_mismatch",
  "bad_request",
  "frame_too_large",
  "invalid_params",
  "unknown_method",
  "unsupported_capability",
  "capability_unavailable",
  "idempotency_conflict",
  "not_found",
  "quota_exceeded",
  "worker_denied",
  "permission_denied",
  "approval_required",
] as const;
const CORE_JOB_STATES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
] as const;
export const CORE_MAX_FRAME_BYTES = 1048576;
export type CoreMethod = (typeof CORE_METHODS)[number];
export type CoreErrorCode = (typeof CORE_ERROR_CODES)[number];
export type CoreJobState = (typeof CORE_JOB_STATES)[number];
