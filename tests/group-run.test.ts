// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { runGroup, runProject } from "../src/group-run.js";

type RunApi = Parameters<typeof runGroup>[0];
const projectId = `prj_${"1".repeat(32)}`;
const groupId = `tgr_${"2".repeat(32)}`;
const testA = `tst_${"a".repeat(32)}`;
const testB = `tst_${"b".repeat(32)}`;
const requestKey = "batch-2026-12-30";

const runFor = (testId: string, version: number, overrides: Record<string, unknown> = {}) => ({
  id: `run_${(testId === testA ? "3" : "4").repeat(32)}`,
  project_id: projectId,
  test_group_id: groupId,
  test_id: testId,
  test_version: version,
  context_schema_version: 4,
  context_hash: `sha256:${"e".repeat(64)}`,
  status: "READY",
  ...overrides,
});

function harness(overrides: {
  readonly group?: unknown;
  readonly tests?: Record<string, { version: number; group_id?: string | null; group_ids?: string[]; enabled?: boolean }>;
  readonly create?: (testId: string) => unknown;
  readonly start?: (runId: string) => unknown;
  readonly cancel?: (runId: string) => unknown;
} = {}) {
  const tests = overrides.tests ?? { [testA]: { version: 3 }, [testB]: { version: 3 } };
  const operation = vi.fn(async (path: string, method?: string, body?: unknown, _version?: number, _key?: string) => {
    if (path === "/v1/runs" && method === "POST") {
      const testId = (body as { test_id: string }).test_id;
      return overrides.create?.(testId) ?? runFor(testId, tests[testId]?.version ?? 1);
    }
    if (path.endsWith("/start")) return overrides.start?.(path) ?? { status: "RUNNING" };
    if (path.endsWith("/cancel")) return overrides.cancel?.(path) ?? { status: "CANCELLED" };
    if (path === `/v1/test-groups/${groupId}`) {
      return overrides.group ?? { test_group: { id: groupId, project_id: projectId } };
    }
    const testId = path.replace("/v1/tests/", "");
    const test = tests[testId];
    if (path.startsWith("/v1/tests/") && test) {
      return { test: {
        id: testId, project_id: projectId, group_id: test.group_id === undefined ? groupId : test.group_id,
        enabled: test.enabled ?? true, version: test.version, ...(test.group_ids ? { group_ids: test.group_ids } : {}),
      } };
    }
    throw new Error(`Unexpected ${method ?? "GET"} ${path}`);
  });
  return { operation, api: { operation } as unknown as RunApi };
}

const mutations = (operation: ReturnType<typeof harness>["operation"], suffix: string) =>
  operation.mock.calls.filter(([path]) => path.startsWith("/v1/runs") && path.endsWith(suffix));

describe("group run dispatch guards", () => {
  it("rejects an out-of-contract selection before calling the API", async () => {
    const selection = [{ test_id: testA, version: 3 }];
    const cases = [
      { project_id: "prj_bad", group_id: groupId, request_key: requestKey, selection },
      { project_id: projectId, group_id: "tgr_bad", request_key: requestKey, selection },
      { project_id: projectId, group_id: groupId, request_key: "short", selection },
      { project_id: projectId, group_id: groupId, request_key: requestKey, selection: [] },
      { project_id: projectId, group_id: groupId, request_key: requestKey, selection: [selection[0]!, selection[0]!] },
      { project_id: projectId, group_id: groupId, request_key: requestKey, selection: [{ test_id: testA, version: 0 }] },
      { project_id: projectId, group_id: groupId, request_key: requestKey, selection, parallel: 21 },
    ];
    for (const input of cases) {
      const { api, operation } = harness();
      await expect(runGroup(api, input as never)).rejects.toThrow(
        "Group Run requires Project, Group, a stable request key and 1–20 unique Test IDs with versions",
      );
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it("dispatches every selected Test with stable per-operation idempotency keys", async () => {
    const { api, operation } = harness();
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey,
      selection: [{ test_id: testB, version: 3 }, { test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({ status: "DISPATCHED", atomic: false, project_id: projectId, group_id: groupId });
    expect(result.children).toHaveLength(2);
    expect(result.selection.map((s: { test_id: string }) => s.test_id)).toEqual([testA, testB]);
    expect(result.children[0]).toMatchObject({ test_id: testA, started: true, status: "RUNNING" });
    const keys = operation.mock.calls
      .filter(([, method]) => method === "POST")
      .map(([, , , , key]) => String(key));
    expect(keys).toHaveLength(4);
    expect(keys.every((key) => /^group-[a-f0-9]{64}$/.test(key))).toBe(true);
    expect(new Set(keys).size).toBe(4);
  });

  it("stops before any Run exists when the Group now belongs to another Project", async () => {
    const { api, operation } = harness({ group: { test_group: { id: groupId, project_id: `prj_${"9".repeat(32)}` } } });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey,
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({
      status: "INCOMPLETE", code: "SELECTION_NOT_VERIFIED", stopped_at: { stage: "PREFLIGHT", test_id: null },
    });
    expect(mutations(operation, "/start")).toHaveLength(0);
    expect(operation.mock.calls.filter(([path]) => path === "/v1/runs")).toHaveLength(0);
  });

  it.each([
    ["a newer Test version", { version: 4 }],
    ["a disabled Test", { version: 3, enabled: false }],
    ["a Test moved out of the Group", { version: 3, group_id: `tgr_${"8".repeat(32)}` }],
  ])("stops before creating a Run when the selection now shows %s", async (_label, drift) => {
    const { api, operation } = harness({ tests: { [testA]: drift } });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey,
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({ status: "INCOMPLETE", code: "SELECTION_NOT_VERIFIED", stopped_at: { stage: "PREFLIGHT", test_id: testA } });
    expect(operation.mock.calls.filter(([path]) => path === "/v1/runs")).toHaveLength(0);
  });

  it("reports a binding failure when a created Run does not carry the immutable Test version", async () => {
    const { api, operation } = harness({ create: (testId) => runFor(testId, 9) });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey,
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({
      status: "INCOMPLETE", code: "IMMUTABLE_SELECTION_NOT_VERIFIED", stopped_at: { stage: "BINDING", test_id: testA },
    });
    expect(result.children[0]).toMatchObject({ cleanup: "CANCELLED_BEFORE_START" });
    expect(mutations(operation, "/start")).toHaveLength(0);
  });

  it("cancels known READY children and keeps their ids when a later create fails", async () => {
    const { api, operation } = harness({
      create: (testId) => {
        if (testId === testB) throw new Error("workspace lock timeout");
        return runFor(testId, 3);
      },
    });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey, parallel: 1,
      selection: [{ test_id: testA, version: 3 }, { test_id: testB, version: 3 }],
    });
    expect(result).toMatchObject({
      status: "INCOMPLETE", code: "MUTATION_OUTCOME_REQUIRES_RECONCILIATION", stopped_at: { stage: "CREATE", test_id: testB },
    });
    expect(result.children).toHaveLength(1);
    expect(result.children[0]).toMatchObject({ test_id: testA, cleanup: "CANCELLED_BEFORE_START" });
    expect(mutations(operation, "/start")).toHaveLength(0);
    expect(mutations(operation, "/cancel")).toHaveLength(1);
  });

  it("records an unknown cancellation outcome instead of claiming cleanup succeeded", async () => {
    const { api, operation } = harness({
      create: (testId) => {
        if (testId === testB) throw new Error("workspace lock timeout");
        return runFor(testId, 3);
      },
      cancel: () => { throw new Error("cancel timed out"); },
    });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey, parallel: 1,
      selection: [{ test_id: testA, version: 3 }, { test_id: testB, version: 3 }],
    });
    expect(result.children[0]).toMatchObject({ cleanup: "CANCELLATION_OUTCOME_UNKNOWN" });
    expect(mutations(operation, "/cancel")).toHaveLength(1);
  });

  it("never cancels after a start attempt and reports the ambiguity for reconciliation", async () => {
    const { api, operation } = harness({ start: () => { throw new Error("start timed out"); } });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey, parallel: 1,
      selection: [{ test_id: testA, version: 3 }, { test_id: testB, version: 3 }],
    });
    expect(result).toMatchObject({
      status: "INCOMPLETE", code: "MUTATION_OUTCOME_REQUIRES_RECONCILIATION", stopped_at: { stage: "START", test_id: testA },
    });
    expect(mutations(operation, "/cancel")).toHaveLength(0);
    expect(mutations(operation, "/start")).toHaveLength(1);
  });

  it("reuses a Run that is no longer READY instead of starting it again", async () => {
    const { api, operation } = harness({
      create: (testId) => runFor(testId, 3, { status: "RUNNING" }),
    });
    const result = await runGroup(api, {
      project_id: projectId, group_id: groupId, request_key: requestKey,
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result.children[0]).toMatchObject({ status: "RUNNING", started: false, reused: true });
    expect(mutations(operation, "/start")).toHaveLength(0);
  });
});

describe("project run dispatch guards", () => {
  it("rejects an out-of-contract selection before calling the API", async () => {
    const cases = [
      { project_id: "prj_bad", request_key: requestKey, selection: [{ test_id: testA, version: 1 }] },
      { project_id: projectId, request_key: requestKey, selection: [] },
      { project_id: projectId, request_key: requestKey, selection: [{ test_id: testA, version: 1 }], parallel: 51 },
      { project_id: projectId, request_key: requestKey, selection: [{ test_id: testA, version: 1 }], group_ids: [] },
      { project_id: projectId, request_key: requestKey, selection: [{ test_id: testA, version: 1 }], group_ids: [groupId, groupId] },
    ];
    for (const input of cases) {
      const { api, operation } = harness();
      await expect(runProject(api, input as never)).rejects.toThrow(
        "Project Run requires Project, a stable request key, parallel 1–50 and 1–50 unique Test IDs with versions",
      );
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it("stops before any Run exists when a selected Group belongs to another Project", async () => {
    const { api, operation } = harness({ group: { test_group: { id: groupId, project_id: `prj_${"9".repeat(32)}` } } });
    const result = await runProject(api, {
      project_id: projectId, request_key: requestKey, group_ids: [groupId],
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({ status: "INCOMPLETE", code: "SELECTION_NOT_VERIFIED", stopped_at: { stage: "PREFLIGHT" } });
    expect(operation.mock.calls.filter(([path]) => path === "/v1/runs")).toHaveLength(0);
  });

  it("dispatches when a Test reaches the selection through a secondary Group", async () => {
    const { api, operation } = harness({
      tests: { [testA]: { version: 3, group_id: null, group_ids: [groupId] } },
      create: (testId) => runFor(testId, 3, { test_group_id: null }),
    });
    const result = await runProject(api, {
      project_id: projectId, request_key: requestKey, group_ids: [groupId],
      selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({ status: "DISPATCHED", parallel: 1, atomic: false });
    expect(mutations(operation, "/start")).toHaveLength(1);
  });

  it("stops before creating a Run when the Test version moved on", async () => {
    const { api, operation } = harness({ tests: { [testA]: { version: 4 } } });
    const result = await runProject(api, {
      project_id: projectId, request_key: requestKey, selection: [{ test_id: testA, version: 3 }],
    });
    expect(result).toMatchObject({ status: "INCOMPLETE", code: "SELECTION_NOT_VERIFIED", stopped_at: { test_id: testA } });
    expect(operation.mock.calls.filter(([path]) => path === "/v1/runs")).toHaveLength(0);
  });
});
