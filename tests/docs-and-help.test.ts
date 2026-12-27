// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

const HEX32 = "a".repeat(32);
const DOC_FILES = [
  "README.md",
  "docs/CAPABILITIES.md",
  "docs/REPOSITORY_PARITY.md",
  "skills/qa-army-cli/SKILL.md",
  "skills/qa-army-cli/references/capabilities.md",
  "examples/README.md",
] as const;

const PLACEHOLDERS: Readonly<Record<string, string>> = {
  "<workspaceId>": "wsp_...",
  "<projectId>": "prj_...",
  "<testId>": "tst_...",
  "<runId>": "run_...",
  "<new-file>": "new-file.png",
  "<login-email>": "you@example.com",
  "<40-hex-sha>": "a".repeat(40),
  "$(cat test.json)": '{"name":"Smoke","enabled":true,"steps":[{"type":"assert","instruction":"Heading visible","enabled":true}]}',
  JSON: "{}",
};

function commandsIn(markdown: string): string[] {
  return [...markdown.matchAll(/```(?:bash|sh|shell)?\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1]!.replace(/\\\n\s*/g, " ").split("\n"))
    .map((line) => line.trim())
    .filter((line) => /^(?:[A-Z_]+=\S+ )?qa-army /.test(line));
}

function tokenizeCommand(command: string): string[] {
  let text = command.replace(/^(?:[A-Z_]+=\S+ )?qa-army /, "").replace(/ \[(--[^\]]+)\]/g, " $1");
  for (const [name, value] of Object.entries(PLACEHOLDERS)) text = text.replaceAll(name, value);
  return [...text.matchAll(/'([^']*)'|"((?:\{.*\}|[^"]*))"|(\S+)/g)]
    .map((match) => (match[1] ?? match[2] ?? match[3]!).replaceAll(/\b(wsp|prj|tgr|tst|run|int|prv|evd|mem|nbd)_\.\.\./g, `$1_${HEX32}`));
}

async function invokeCli(args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const request = vi.fn(async (input: string | URL | Request) => {
    calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const profileStore = {
    location: { backend: "test", service: "qa.army.cli", account: "profile" } as const,
    get: vi.fn(async () => undefined),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => false),
  };
  const agentStore = {
    location: { backend: "test", service: "qa.army.cli", account: "agent" } as const,
    get: vi.fn(async () => undefined),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => false),
  };

  const code = await runCli(
    args,
    {
      QA_ARMY_ACCESS_TOKEN: "test-access-token",
      QA_ARMY_BUILD_SOURCE_SECRET: "build-source-secret",
    },
    { out: (line) => out.push(line), error: (line) => err.push(line) },
    request,
    undefined,
    undefined,
    profileStore,
    undefined,
    agentStore,
  );
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

describe("CLI --help completeness and documented command parsing", () => {
  it("lists every supported resource action in `<resource> --help`", async () => {
    const cap = await invokeCli(["capabilities", "--json"]);
    expect(cap.code).toBe(0);
    const { supported } = JSON.parse(cap.out) as { supported: string[] };

    const missing: string[] = [];
    for (const command of supported) {
      const [resource, action] = command.split(" ");
      if (!action || ["create", "request"].includes(resource!)) continue;
      const help = await invokeCli([resource!, "--help"]);
      expect(help.code).toBe(0);
      const listed = /<([a-z|-]+)>/.exec(help.out)?.[1]?.split("|") ?? [];
      if (!listed.includes(action)) missing.push(`${resource} ${action}`);
    }

    expect([...new Set(missing)]).toEqual([]);
  });

  it("includes dedicated help output for members, invitations, signals, and memories delete", async () => {
    const members = await invokeCli(["members", "--help"]);
    const invitations = await invokeCli(["invitations", "--help"]);
    const signals = await invokeCli(["signals", "--help"]);
    const memories = await invokeCli(["memories", "--help"]);

    expect(members.code).toBe(0);
    expect(members.out).toContain("qa-army members <list>");
    expect(invitations.code).toBe(0);
    expect(invitations.out).toContain("qa-army invitations <create>");
    expect(signals.code).toBe(0);
    expect(signals.out).toContain("qa-army signals <send|list>");
    expect(memories.code).toBe(0);
    expect(memories.out).toContain("|delete|");
  });

  it("accepts every documented code-block command across README, docs, skills, and examples", async () => {
    const commands = DOC_FILES.flatMap((file) =>
      commandsIn(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).map((command) => ({ file, command })),
    );
    expect(commands.length).toBeGreaterThan(0);

    for (const { file, command } of commands) {
      const args = tokenizeCommand(command);
      const result = await invokeCli(args);
      const accepted =
        result.code === 0
        || result.calls.length > 0
        || (args[0] === "request" && result.code === 2);
      expect(accepted, `${file}: ${command} -> ${result.err || result.out}`).toBe(true);
    }
  });
});
