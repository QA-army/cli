// SPDX-License-Identifier: MIT
// Copyright (c) 2026 QA.army
import type { VenkatApi } from "./api.js";

export const batchActions = ["create", "get", "cancel", "retry"] as const;
export type BatchRequest =
  | { action: "create"; projectId: string; groupId?: string; key: string }
  | { action: "get"; projectId: string; batchId: string }
  | { action: "cancel"; projectId: string; batchId: string; key: string }
  | { action: "retry"; projectId: string; batchId: string; memberId: string; key: string };

function invalid(): never {
  throw new Error("QA.army returned an invalid Run batch.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : invalid();
}

function identifier(value: unknown, prefix: string) {
  const result = text(value);
  return result.startsWith(prefix + "_") && /^[a-f0-9]{32}$/.test(result.slice(prefix.length + 1)) ? result : invalid();
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}

function state<const T extends string>(value: unknown, values: readonly T[]): T {
  return values.find((item) => item === value) ?? invalid();
}

function readMember(value: unknown) {
  const row = record(value);
  return {
    id: identifier(row.id, "btm"),
    test_id: identifier(row.test_id, "tst"),
    test_version: positive(row.test_version),
    test_name: text(row.test_name),
    test_group_id: row.test_group_id === null ? null : identifier(row.test_group_id, "tgr"),
    attempt_number: positive(row.attempt_number),
    retry_of_member_id: row.retry_of_member_id === null ? null : identifier(row.retry_of_member_id, "btm"),
    run_id: row.run_id === null ? null : identifier(row.run_id, "run"),
    admission_status: state(row.admission_status, ["PENDING", "ADMITTED", "REJECTED", "CANCELLED"]),
    run_status: row.run_status === null ? null : state(row.run_status, ["READY", "QUEUED", "PROVISIONING", "RUNNING", "PASSED", "FAILED", "ERROR", "CANCELLED"]),
    queue_state: row.queue_state == null ? null : state(row.queue_state, ["WAITING", "DISPATCH_PENDING", "CLAIMED", "TERMINAL"]),
    ledger_state: row.ledger_state == null ? null : state(row.ledger_state, ["RESERVED", "CONSUMED", "RELEASED"]),
    reason: row.reason === null ? null : text(row.reason),
  };
}

export async function projectRunBatch(api: VenkatApi, request: BatchRequest) {
  const projectPath = `/v1/projects/${encodeURIComponent(request.projectId)}/run-batches`;
  const path = request.action === "create" ? projectPath : projectPath + "/" + encodeURIComponent(request.batchId);
  let response: unknown;
  switch (request.action) {
    case "create":
      response = await api.operation(path, "POST", request.groupId ? { test_group_id: request.groupId } : {}, undefined, request.key);
      break;
    case "get":
      response = await api.operation(path);
      break;
    case "cancel":
      response = await api.operation(path + "/cancel", "POST", {}, undefined, request.key);
      break;
    case "retry":
      response = await api.operation(path + "/members/" + encodeURIComponent(request.memberId) + "/retry", "POST", {}, undefined, request.key);
      break;
  }
  const row = record(record(response).batch);
  if (row.project_id !== request.projectId || !Array.isArray(row.members)) return invalid();
  if (request.action !== "create" && row.id !== request.batchId) return invalid();
  if (request.action === "create" && row.test_group_id !== (request.groupId ?? null)) return invalid();
  const members = row.members.map(readMember);
  if (new Set(members.map((member) => member.id)).size !== members.length) return invalid();
  return { batch: {
    id: identifier(row.id, "bat"),
    workspace_id: identifier(row.workspace_id, "wsp"),
    project_id: request.projectId,
    test_group_id: row.test_group_id === null ? null : identifier(row.test_group_id, "tgr"),
    status: state(row.status, ["PENDING", "RUNNING", "COMPLETED", "CANCELLED"]),
    created_at: text(row.created_at),
    cancellation_requested_at: row.cancellation_requested_at === null ? null : text(row.cancellation_requested_at),
    members,
  } };
}
