// SPDX-License-Identifier: MIT
// Bugs where the CLI, its help and its docs told people different things.
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cli, hex32 } from "./harness.js";

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const docs = ["README.md", "docs/CAPABILITIES.md", "docs/REPOSITORY_PARITY.md", "skills/qa-army-cli/SKILL.md", "skills/qa-army-cli/references/capabilities.md"];
const placeholders: Record<string, string> = {
  "<workspaceId>": "wsp_...", "<projectId>": "prj_...", "<testId>": "tst_...", "<runId>": "run_...", "<new-file>": "new-file.png",
  "<login-email>": "you@example.com", "<40-hex-sha>": "a".repeat(40), "$(cat test.json)": '{"name":"Smoke","enabled":true,"steps":[{"type":"assert","instruction":"Heading visible","enabled":true}]}', JSON: "{}",
};

/** Every `qa-army ...` line inside a code block, with continued lines joined. */
function commandsIn(markdown: string): string[] {
  return [...markdown.matchAll(/```(?:bash|sh|shell)?\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1]!.replace(/\\\n\s*/g, " ").split("\n"))
    .map((line) => line.trim())
    .filter((line) => /^(?:[A-Z_]+=\S+ )?qa-army /.test(line));
}

function words(command: string, hex: string): string[] {
  let text = command.replace(/^(?:[A-Z_]+=\S+ )?qa-army /, "").replace(/ \[(--[^\]]+)\]/g, " $1");
  for (const [name, value] of Object.entries(placeholders)) text = text.replaceAll(name, value);
  return [...text.matchAll(/'([^']*)'|"((?:\{.*\}|[^"]*))"|(\S+)/g)]
    .map((match) => (match[1] ?? match[2] ?? match[3]!).replaceAll(/\b(wsp|prj|tgr|tst|run|int|prv|evd|mem|nbd)_\.\.\./g, `$1_${hex}`));
}

const switches = new Set(["--json", "--wait", "--print-link"]);
/** Splits a command into its name and its options, so options can be reordered. */
function parts(args: readonly string[]) {
  const first = args.findIndex((arg) => arg.startsWith("--"));
  const options: string[][] = [];
  for (let index = first < 0 ? args.length : first; index < args.length; index += 1) {
    const name = args[index]!;
    options.push(switches.has(name) ? [name] : [name, args[++index]!]);
  }
  return { name: args.slice(0, first < 0 ? args.length : first), options };
}

const environment = { QA_ARMY_BUILD_SOURCE_SECRET: "build-source-secret" };
/** A usage error stops before any request. Everything else is either answered locally or sent. */
const accepted = async (args: readonly string[]) => {
  const { code, calls, error, out } = await cli(args, environment);
  return code === 0 || calls.length > 0 || (args[0] === "request" && code === 2) ? "accepted" : `${args.join(" ")}: ${error || out}`;
};

async function everyExampleIsAccepted(commands: readonly string[]) {
  expect(commands.length).toBeGreaterThan(0);
  await fc.assert(fc.asyncProperty(fc.constantFrom(...commands), hex32, fc.nat(), async (command, hex, seed) => {
    const { name, options } = parts(words(command, hex));
    const order = options.map((option, index) => ({ option, rank: (index + 1) * (seed + 7) % 11 })).sort((a, b) => a.rank - b.rank);
    expect(await accepted([...name, ...order.flatMap(({ option }) => option)])).toBe("accepted");
  }), { numRuns: 400, examples: commands.map((command) => [command, "a".repeat(32), 0] as [string, string, number]) });
}

const inventory = async () => JSON.parse((await cli(["capabilities"])).out) as { cli_version: string; supported: string[]; request_capability: string[] };

describe("the CLI, its help and its docs agree", () => {
  it("4351171, 637ba17, 9be6957: every version the CLI prints is the version of the published package", async () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    await fc.assert(fc.asyncProperty(fc.constantFrom("--version", "-V", "--help", "help", "capabilities", "docs"), fc.boolean(), async (command, json) => {
      const { out } = await cli(command === "capabilities" && json ? [command, "--json"] : [command]);
      expect([...new Set(out.match(/\b\d+\.\d+\.\d+\b/g))]).toEqual([version]);
    }));
  });

  it("637ba17, 9be6957: every README install command names one released version, never one newer than this package", () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    const pinned = [...read("README.md").matchAll(/(?:cli@|download\/v|qa-army-cli-)(\d+\.\d+\.\d+)/g)].map((match) => match[1]!);
    expect(pinned.length).toBeGreaterThan(1);
    expect(new Set(pinned).size).toBe(1);
    expect(pinned[0]!.localeCompare(version, "en", { numeric: true })).toBeLessThanOrEqual(0);
  });

  const documented = docs.flatMap((file) => commandsIn(read(file)));
  const shortKey = (command: string) => command.includes("--request-key sig-001 ");

  it("4351171: every command in a doc's code block runs, in any option order", () =>
    everyExampleIsAccepted(documented.filter((command) => !shortKey(command))));

  it.fails("4351171: the documented `memories ingest-signal` runs (its request key sig-001 is one character too short)", () =>
    everyExampleIsAccepted(documented.filter(shortKey)));

  it.fails("4351171: every command in examples/README.md runs (`create test` takes no prompt text)", () =>
    everyExampleIsAccepted(commandsIn(read("examples/README.md"))));

  it("4351171: every example the CLI's own help prints runs", async () => {
    const examples: string[] = [];
    for (const command of (await inventory()).supported) {
      const topic = JSON.parse((await cli(["docs", ...command.split(" ").slice(0, 2)])).out) as { examples?: string[] };
      examples.push(...topic.examples ?? []);
    }
    await everyExampleIsAccepted([...new Set(examples)]);
  });

  it("4351171, 637ba17, 9be6957: a documented `tests run` names its Test by the --test option its help lists", async () => {
    const usage = (await cli(["help", "tests", "run"])).out;
    const commands = docs.flatMap((file) => [...read(file).matchAll(/qa-army tests run ([^`\n]*)/g)].map((match) => match[1]!));
    expect(commands.length).toBeGreaterThan(3);
    for (const command of commands) {
      expect(command).toMatch(/^--/);
      for (const option of command.match(/--[a-z-]+/g)!) if (option !== "--json") expect(usage).toContain(option);
    }
  });

  it("4ad1d53, 9be6957: every command listed as supported exists, and every one listed as missing says so", async () => {
    const { supported, request_capability: missing } = await inventory();
    await fc.assert(fc.asyncProperty(fc.constantFrom(...supported, ...missing), async (command) => {
      const { code, error } = await cli(command === "run (local browser)" ? ["run"] : command.split(" "));
      expect(error).not.toMatch(/^Unknown command/);
      if (missing.includes(command)) expect(code).toBe(2);
      else if (command !== "request capability") expect(code).not.toBe(2);
    }), { examples: [...supported, ...missing].map((command) => [command] as [string]) });
  });

  const actionsMissingFromHelp = async () => {
    const absent: string[] = [];
    for (const command of (await inventory()).supported) {
      const [resource, action] = command.split(" ");
      if (!action || ["create", "request"].includes(resource!)) continue;
      const listed = /<([a-z|-]+)>/.exec((await cli([resource!, "--help"])).out)?.[1]?.split("|") ?? [];
      if (!listed.includes(action)) absent.push(`${resource} ${action}`);
    }
    return [...new Set(absent)];
  };

  const withoutHelp = ["members list", "invitations create", "signals send", "signals list", "memories delete"];

  it("4ad1d53, 9be6957: a resource's help names every supported action, apart from the known gaps", async () => {
    expect((await actionsMissingFromHelp()).filter((command) => !withoutHelp.includes(command))).toEqual([]);
  });

  it.fails("4ad1d53, 9be6957: a resource's help names every supported action (memories omits delete; members, invitations and signals have no help)", async () => {
    expect(await actionsMissingFromHelp()).toEqual([]);
  });
});
