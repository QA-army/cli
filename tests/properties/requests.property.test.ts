// SPDX-License-Identifier: MIT
// Bugs in what the CLI sends: credentials, references and concurrent Run starts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runGroup, runProject } from "../../src/group-run.js";
import { cli, hex32, idOf, requestKey } from "./harness.js";

const secret = fc.stringMatching(/^[A-Za-z0-9+]{12,40}$/).map((value) => `s3cret${value}`);
const project = idOf("prj");

const importing = (projectId: string, key: string, body: unknown) =>
  cli(["builds", "import", "--project", projectId, "--request-key", key, "--input", JSON.stringify(body)]);

describe("1714bc3: a build credential never leaves through the wrong door", () => {
  const release = fc.record({
    source: fc.constantFrom("firebase_app_distribution", "apple_testflight"),
    platform: fc.constantFrom("ios", "android", "desktop"),
    build_id: fc.stringMatching(/^[a-z0-9]{1,12}$/),
  });
  const snake = ["api_key", "secret", "p8", "private_key", "token", "binary_download_uri", "download_url", "signed_url"];
  const camel = (name: string) => name.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase());

  const neverSent = (names: readonly string[]) =>
    fc.assert(fc.asyncProperty(project, requestKey, release, fc.constantFrom(...names), fc.oneof(secret, fc.constant(null)), async (projectId, key, body, name, value) => {
      const { code, calls, error } = await importing(projectId, key, { ...body, [name]: value });
      expect({ code, calls }).toEqual({ code: 1, calls: [] });
      if (value) expect(error).not.toContain(value);
    }));

  it("1714bc3: builds import refuses a secret or download field in snake_case and camelCase", () =>
    neverSent(snake.flatMap((name) => [name, camel(name)])));

  it.fails("1714bc3: it refuses them in every other casing, and refuses service_account (ApiKey and service_account are sent)", () =>
    neverSent([...snake.map((name) => camel(`_${name}`)), ...snake.map((name) => name.toUpperCase()), "service_account", "serviceAccount"]));

  it("1714bc3: builds import still sends every clean release unchanged, with its request key", () =>
    fc.assert(fc.asyncProperty(project, requestKey, release, async (projectId, key, body) => {
      const { code, calls } = await importing(projectId, key, body);
      expect(code).toBe(0);
      expect(calls).toEqual([{ path: `/v1/projects/${projectId}/builds/import`, method: "POST", key, body }]);
    })));

  it("1714bc3: a credential option stops any command before a request and is never printed back", () =>
    fc.assert(fc.asyncProperty(
      fc.constantFrom(["builds", "sources-connect"], ["builds", "import"], ["projects", "list"], ["tests", "run"], ["capabilities"], ["--help"]),
      fc.constantFrom("--secret", "--p8", "--private-key", "--service-account", "--token", "--api-key"),
      secret, project, fc.boolean(),
      async (command, option, value, projectId, last) => {
        const rest = [["--project", projectId], [option, value]];
        const { code, calls, out, error } = await cli([...command, ...(last ? rest : rest.reverse()).flat()]);
        expect({ code, calls }).toEqual({ code: 1, calls: [] });
        expect(out + error).not.toContain(value);
      },
    )));
});

describe("9198fcc: bug commands reach exactly the bug that was named", () => {
  const bug = fc.oneof(idOf("bug"), fc.tuple(fc.stringMatching(/^[A-Z0-9]{2,8}$/), fc.integer({ min: 1, max: 99_999 })).map(([prefix, n]) => `${prefix}-${n}`));
  const commands = [
    { args: ["show"], method: "GET", suffix: "" },
    { args: ["triage", "--action", "accept"], method: "PATCH", suffix: "" },
    { args: ["fix", "--request-key", "fix-request-1"], method: "POST", suffix: "/fix" },
  ];

  it("9198fcc: a bug ID or key goes into the path of that Project, for show, triage and fix", () =>
    fc.assert(fc.asyncProperty(fc.constantFrom(...commands), project, bug, async ({ args, method, suffix }, projectId, ref) => {
      const { code, calls } = await cli(["bugs", args[0]!, "--project", projectId, "--bug", ref, ...args.slice(1)]);
      expect(code).toBe(0);
      expect(calls.map((call) => [call.method, call.path])).toEqual([[method, `/v1/projects/${projectId}/bugs/${ref}${suffix}`]]);
    })));

  it("9198fcc: anything that is not a bug ID or key is refused before a request", () => {
    const nearly = fc.oneof(
      bug.map((ref) => ref.toLowerCase()).filter((ref) => !/^bug_|^[0-9]+-/.test(ref)),
      bug.chain((ref) => fc.constantFrom(`${ref}/fix`, `${ref}?x=1`, ` ${ref}`, `${ref}\n`, `../${ref}`)),
      fc.string({ minLength: 1 }).filter((text) => !/^(?:bug_[a-f0-9]{32}|[A-Z0-9]{2,8}-[1-9][0-9]*)$/.test(text)),
    );
    return fc.assert(fc.asyncProperty(fc.constantFrom(...commands), project, nearly, async ({ args }, projectId, ref) => {
      const { code, calls } = await cli(["bugs", args[0]!, "--project", projectId, "--bug", ref, ...args.slice(1)]);
      expect({ code, calls }).toEqual({ code: 1, calls: [] });
    }));
  });
});

describe("eadca6f: concurrent Run starts", () => {
  const PROJECT = `prj_${"1".repeat(32)}`;
  const GROUP = `tgr_${"2".repeat(32)}`;

  /** The part of the API a Group or Project Run uses. Starts settle when the scheduler says so. */
  function fakeApi(tests: readonly { hex: string; ready: boolean }[], failing: ReadonlySet<string>, scheduler: fc.Scheduler) {
    const started: string[] = [];
    const keys: string[] = [];
    const seen = { live: 0, peak: 0, startedAfterFailure: 0, failed: false };
    const ready = new Map(tests.map((test) => [test.hex, test.ready]));
    const operation = async (path: string, _method?: string, body?: unknown, _version?: number, key?: string) => {
      if (key) keys.push(key);
      const hex = /_([a-f0-9]{32})/.exec(path)?.[1] ?? "";
      if (path.startsWith("/v1/test-groups/")) return { test_group: { id: GROUP, project_id: PROJECT } };
      if (path.startsWith("/v1/tests/")) return { test: { id: `tst_${hex}`, project_id: PROJECT, group_id: GROUP, enabled: true, version: 1 } };
      if (path === "/v1/runs") {
        const testId = (body as { test_id: string }).test_id;
        return {
          id: `run_${testId.slice(4)}`, status: ready.get(testId.slice(4)) ? "READY" : "RUNNING", project_id: PROJECT, test_group_id: GROUP,
          test_id: testId, test_version: 1, context_schema_version: 5, context_hash: `sha256:${"a".repeat(64)}`,
        };
      }
      started.push(hex);
      if (seen.failed) seen.startedAfterFailure += 1;
      seen.peak = Math.max(seen.peak, seen.live += 1);
      await scheduler.schedule(Promise.resolve(), hex);
      seen.live -= 1;
      if (failing.has(hex)) { seen.failed = true; throw new Error("start failed"); }
      return { status: "QUEUED" };
    };
    return { operation, started, keys, seen };
  }

  const scenario = fc.uniqueArray(fc.record({ hex: hex32, ready: fc.boolean(), fails: fc.boolean() }), { selector: (test) => test.hex, minLength: 1, maxLength: 20 });
  interface Receipt { status: string; children: Record<string, unknown>[]; stopped_at?: { stage: string; test_id: string | null } }
  const run = (kind: "group" | "project", api: { operation: never }, tests: readonly { hex: string }[], parallel: number): Promise<Receipt> => {
    const input = { project_id: PROJECT, request_key: "stable-request-key", selection: tests.map(({ hex }) => ({ test_id: `tst_${hex}`, version: 1 })), parallel };
    return kind === "group" ? runGroup(api, { ...input, group_id: GROUP }) : runProject(api, { ...input, group_ids: [GROUP] });
  };

  it("eadca6f: every ready Run starts once, never more than --parallel at a time, in any completion order", () =>
    fc.assert(fc.asyncProperty(fc.constantFrom("group" as const, "project" as const), scenario, fc.integer({ min: 1, max: 20 }), fc.scheduler(), async (kind, tests, parallel, scheduler) => {
      const api = fakeApi(tests, new Set(), scheduler);
      const receipt = await scheduler.waitFor(run(kind, api as never, tests, parallel));
      const readyIds = tests.filter((test) => test.ready).map((test) => test.hex);
      expect(receipt.status).toBe("DISPATCHED");
      expect([...api.started].sort()).toEqual([...readyIds].sort());
      expect(api.seen.peak).toBeLessThanOrEqual(parallel);
      expect(new Set(api.keys).size).toBe(api.keys.length);
      for (const child of receipt.children) {
        const wasReady = readyIds.includes(String(child.run_id).slice(4));
        expect({ started: child.started, reused: child.reused }).toEqual(wasReady ? { started: true, reused: undefined } : { started: false, reused: true });
      }
    }), { numRuns: 60 }));

  it("eadca6f: after a failed start nothing new starts and the receipt says which Runs really started", () =>
    fc.assert(fc.asyncProperty(fc.constantFrom("group" as const, "project" as const), scenario, fc.integer({ min: 1, max: 20 }), fc.scheduler(), async (kind, tests, parallel, scheduler) => {
      const failing = new Set(tests.filter((test) => test.ready && test.fails).map((test) => test.hex));
      fc.pre(failing.size > 0);
      const api = fakeApi(tests, failing, scheduler);
      const receipt = await scheduler.waitFor(run(kind, api as never, tests, parallel));
      expect(receipt.status).toBe("INCOMPLETE");
      expect(receipt.stopped_at?.stage).toBe("START");
      expect(failing).toContain(receipt.stopped_at?.test_id?.slice(4));
      expect(api.seen.startedAfterFailure).toBe(0);
      const confirmed = api.started.filter((hex) => !failing.has(hex)).sort();
      expect(receipt.children.filter((child) => child.started === true).map((child) => String(child.run_id).slice(4)).sort()).toEqual(confirmed);
    }), { numRuns: 60 }));
});
