// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { NativePendingAgentClaimStore, validPendingClaim } from "../src/agent-pending-claim.js";
import type { NativeKeyringEntry } from "../src/auth-store.js";
import type { AgentRegistration } from "../src/workos-agent-registration.js";

const registration: AgentRegistration = {
  registrationId: `agent_reg_${"a".repeat(32)}`,
  claimToken: `clm_${"b".repeat(32)}`,
  verificationUri: `https://api.qa.army/auth/agent/claim?token=${"c".repeat(32)}`,
  claimExpiresAt: "2026-12-30T01:00:00.000Z",
  verificationExpiresAt: "2026-12-30T01:10:00.000Z",
};
const pending = { registration, loginHint: "engineer@qa.army" };
const entry = (overrides: Partial<NativeKeyringEntry> = {}) => ({
  getPassword: vi.fn(async () => undefined),
  setPassword: vi.fn(async () => undefined),
  deleteCredential: vi.fn(async () => true),
  ...overrides,
}) as unknown as NativeKeyringEntry;

describe("pending agent claim store", () => {
  it("namespaces the pending claim beside the identity it belongs to", () => {
    expect(new NativePendingAgentClaimStore().account).toBe("agent-identity.pending-claim");
    expect(new NativePendingAgentClaimStore("agent-identity.work").account).toBe("agent-identity.work.pending-claim");
  });

  it("returns the stored claim and treats an empty slot as no claim", async () => {
    const store = new NativePendingAgentClaimStore("agent-identity", async () =>
      entry({ getPassword: vi.fn(async () => JSON.stringify(pending)) }));
    await expect(store.get()).resolves.toEqual(pending);
    const empty = new NativePendingAgentClaimStore("agent-identity", async () => entry());
    await expect(empty.get()).resolves.toBeUndefined();
  });

  it("treats an unreadable or unrecognized stored value as no claim instead of failing", async () => {
    for (const stored of ["{not json", JSON.stringify({ ...pending, extra: true }), JSON.stringify("claim"), JSON.stringify([pending])]) {
      const store = new NativePendingAgentClaimStore("agent-identity", async () =>
        entry({ getPassword: vi.fn(async () => stored) }));
      await expect(store.get()).resolves.toBeUndefined();
    }
  });

  it("reports an unavailable credential store on read, write, and delete", async () => {
    const failing = () => entry({
      getPassword: vi.fn(async () => { throw new Error("keyring locked"); }),
      setPassword: vi.fn(async () => { throw new Error("keyring locked"); }),
      deleteCredential: vi.fn(async () => { throw new Error("keyring locked"); }),
    });
    const store = new NativePendingAgentClaimStore("agent-identity", async () => failing());
    await expect(store.get()).rejects.toThrow("The native operating-system credential store is unavailable");
    await expect(store.set(pending)).rejects.toThrow("The native operating-system credential store is unavailable");
    await expect(store.delete()).rejects.toThrow("The native operating-system credential store is unavailable");
  });

  it("rejects an invalid registration before writing it to the keyring", async () => {
    const setPassword = vi.fn(async () => undefined);
    const store = new NativePendingAgentClaimStore("agent-identity", async () => entry({ setPassword }));
    await expect(store.set({ ...pending, loginHint: "not-an-email" }))
      .rejects.toThrow("WorkOS returned an invalid agent registration");
    expect(setPassword).not.toHaveBeenCalled();
  });

  it("stores the claim as JSON and reports whether a delete removed anything", async () => {
    const setPassword = vi.fn(async () => undefined);
    const store = new NativePendingAgentClaimStore("agent-identity", async () =>
      entry({ setPassword, deleteCredential: vi.fn(async () => false) }));
    await store.set(pending);
    expect(setPassword).toHaveBeenCalledWith(JSON.stringify(pending), expect.any(AbortSignal));
    await expect(store.delete()).resolves.toBe(false);
  });

  it("accepts a claim whose one-use completion has already started", () => {
    expect(validPendingClaim({ ...pending, completionStarted: true })).toBe(true);
    expect(validPendingClaim({ ...pending, completionStarted: false })).toBe(false);
    expect(validPendingClaim({ ...pending, completionStarted: "true" })).toBe(false);
  });

  it.each([
    ["a non-object", "claim"],
    ["an array", [pending]],
    ["a null", null],
    ["a missing registration", { loginHint: "engineer@qa.army" }],
    ["an extra top-level key", { ...pending, claimToken: "clm_x" }],
    ["a malformed login hint", { ...pending, loginHint: "engineer" }],
    ["a login hint with a space", { ...pending, loginHint: "eng ineer@qa.army" }],
    ["a login hint without a domain suffix", { ...pending, loginHint: "engineer@qa" }],
    ["an oversized login hint", { ...pending, loginHint: `${"a".repeat(129)}@qa.army` }],
  ])("rejects %s", (_label, value) => {
    expect(validPendingClaim(value)).toBe(false);
  });

  it.each([
    ["a short registration id", { registrationId: "agent_reg_short" }],
    ["a malformed claim token", { claimToken: "token" }],
    ["an insecure verification URI", { verificationUri: "http://api.qa.army/auth/agent/claim?token=abcdefghijklmnopqrstuvwxyz" }],
    ["a verification URI without a token", { verificationUri: "https://api.qa.army/auth/agent/claim" }],
    ["an unparseable claim expiry", { claimExpiresAt: "soon" }],
    ["a numeric verification expiry", { verificationExpiresAt: 1767225600 }],
    ["an extra registration key", { claimToken: `clm_${"b".repeat(32)}`, unexpected: true } as unknown as AgentRegistration],
  ])("rejects a registration with %s", (_label, overrides) => {
    expect(validPendingClaim({ ...pending, registration: { ...registration, ...overrides } })).toBe(false);
  });
});
