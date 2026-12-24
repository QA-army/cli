// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { PollingClaimApprovalWaiter } from "../src/agent-claim-approval.js";

const attemptToken = `cat_${"A".repeat(24)}_-B6G8`;
const claimToken = `clm_${"C".repeat(26)}`;
const registrationId = `agent_reg_${"R".repeat(26)}`;
const start = Date.parse("2026-12-24T12:00:00.000Z");
const registration = {
  registrationId, claimToken, claimExpiresAt: "2026-12-24T13:00:00.000Z",
  verificationUri: `https://app.qa.army/auth/agent/claim?token=${attemptToken}`,
  verificationExpiresAt: "2026-12-24T12:10:00.000Z",
};
const approved = { status: "approved", registration_id: registrationId, user_code: "BCDF-GHJK" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fixture(...replies: Array<() => Response>) {
  let now = start;
  const request = vi.fn<typeof fetch>(async () => (replies.length > 1 ? replies.shift()! : replies[0]!)());
  const sleep = vi.fn(async (milliseconds: number) => { now += milliseconds; });
  const waiter = new PollingClaimApprovalWaiter(request, "https://api.qa.army", { now: () => now, sleep });
  return { request, sleep, waiter, elapsed: () => now - start };
}

describe("waiting for a browser approval", () => {
  it("polls until the person approves and never sends the claim token to QA.army", async () => {
    const f = fixture(() => reply({ status: "pending" }), () => reply({ status: "pending" }), () => reply(approved));
    await expect(f.waiter.wait(registration)).resolves.toBe("BCDF-GHJK");
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.sleep.mock.calls).toEqual([[5_000], [5_000]]);
    const [url, init] = f.request.mock.calls[0]!;
    expect(url).toBe("https://api.qa.army/v1/agent-auth/claim-attempts/poll");
    expect(init).toMatchObject({ method: "POST", redirect: "error", body: JSON.stringify({ claim_attempt_token: attemptToken }) });
    expect(JSON.stringify(f.request.mock.calls)).not.toContain(claimToken);
  });

  it("keeps waiting through dropped, throttled and failed requests", async () => {
    const f = fixture(() => { throw new Error("offline"); }, () => reply({}, 429), () => reply({}, 503), () => reply(approved));
    await expect(f.waiter.wait(registration)).resolves.toBe("BCDF-GHJK");
    expect(f.request).toHaveBeenCalledTimes(4);
  });

  it("stops when the short-lived link expires", async () => {
    const f = fixture(() => reply({ status: "pending" }));
    await expect(f.waiter.wait(registration)).rejects.toThrow("--new-link true");
    expect(f.elapsed()).toBe(600_000);
  });

  it.each([
    ["another registration", () => reply({ ...approved, registration_id: `agent_reg_${"S".repeat(26)}` })],
    ["a malformed code", () => reply({ ...approved, user_code: attemptToken })],
    ["an unknown status", () => reply({ status: "ok" })],
    ["a refusal", () => reply({}, 404)],
  ])("fails without retrying on %s", async (_label, response) => {
    const f = fixture(response);
    const error = await f.waiter.wait(registration).catch((value: unknown) => value as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(attemptToken);
    expect(f.request).toHaveBeenCalledOnce();
  });
});
