// SPDX-License-Identifier: MIT
// Runs the real CLI in memory: no network, no keychain, no sleeping.
import fc from "fast-check";
import { runCli } from "../../src/cli.js";

export interface Call { readonly path: string; readonly method: string; readonly key: string | null; readonly body: unknown }

export async function cli(args: readonly string[], environment: Record<string, string> = {}) {
  const out: string[] = [];
  const errors: string[] = [];
  const calls: Call[] = [];
  const receipt = { command: "claimed" } as never;
  const store = (account: string) => ({
    location: { service: "qa.army.cli" as const, account },
    get: async () => undefined, set: async () => undefined, delete: async () => false,
  });
  const code = await runCli(
    args,
    { QA_ARMY_ACCESS_TOKEN: "token", ...environment },
    { out: (value) => out.push(value), error: (value) => errors.push(value) },
    async (url, init) => {
      const target = new URL(String(url));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ path: target.pathname + target.search, method: init?.method ?? "GET", key: new Headers(init?.headers).get("idempotency-key"), body });
      return new Response("{}");
    },
    undefined,
    { now: () => 0, sleep: async () => undefined },
    store("profile-api-key"),
    { registerAndClaim: async () => receipt },
    store("agent-identity"),
    undefined,
    { start: async () => receipt, complete: async () => receipt, newLink: async () => receipt },
  );
  return { code, out: out.join("\n"), error: errors.join("\n"), calls };
}

export const hex32 = fc.stringMatching(/^[a-f0-9]{32}$/);
export const idOf = (prefix: string) => hex32.map((value) => `${prefix}_${value}`);
export const requestKey = fc.stringMatching(/^[A-Za-z0-9_.:-]{8,40}$/).filter((key) => !key.startsWith("--"));
