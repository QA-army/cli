// SPDX-License-Identifier: MIT
import type { AgentRegistration } from "./workos-agent-registration.js";
import { PRODUCTION_AGENT_ENDPOINTS } from "./agent-endpoints.js";

const userCodePattern = /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?$/;
const maximumResponseCharacters = 4_096;
const pollIntervalMs = 1_000;
const transientPollIntervalMs = 5_000;
const requestTimeoutMs = 10_000;

/** Waits until the person approves the claim in their browser. Resolves to the one-time code that
 * completes the claim. The code is passed on in memory and never printed or stored. */
export interface ClaimApprovalWaiter {
  wait(registration: AgentRegistration): Promise<string>;
}

export interface ClaimApprovalClock {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

const systemClock: ClaimApprovalClock = {
  now: () => Date.now(),
  sleep: (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }),
};

/** Polls QA.army with the attempt token from the agent's own claim link. The claim token, which
 * WorkOS also requires, is never sent to QA.army. Polling changes nothing, so an interrupted wait
 * can be started again. */
export class PollingClaimApprovalWaiter implements ClaimApprovalWaiter {
  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly apiOrigin: string = PRODUCTION_AGENT_ENDPOINTS.apiOrigin,
    private readonly clock: ClaimApprovalClock = systemClock,
  ) {}

  async wait(registration: AgentRegistration): Promise<string> {
    const attemptToken = new URL(registration.verificationUri).searchParams.get("token") ?? "";
    const deadline = Date.parse(registration.verificationExpiresAt);
    // An approval given just before the deadline is still collected by the check after it.
    for (;;) {
      const lastCheck = this.clock.now() >= deadline;
      const result = await this.check(attemptToken, registration.registrationId);
      if (!result.transient && result.userCode) return result.userCode;
      if (lastCheck) {
        throw new Error("The claim link expired before it was approved; run qa-army auth agent-claim --new-link true for a fresh link");
      }
      const intervalMs = result.transient ? (result.retryAfterMs ?? transientPollIntervalMs) : pollIntervalMs;
      await this.clock.sleep(Math.min(intervalMs, Math.max(deadline - this.clock.now(), 0)));
    }
  }

  private async check(attemptToken: string, registrationId: string): Promise<CheckResult> {
    let response: Response;
    let text: string;
    try {
      response = await this.request(`${this.apiOrigin}/v1/agent-auth/claim-attempts/poll`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ claim_attempt_token: attemptToken }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      text = await response.text();
    } catch {
      return { transient: true }; // A dropped request is retried until the link expires.
    }
    if (response.status === 429 || response.status >= 500) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.clock.now());
      return retryAfterMs === undefined ? { transient: true } : { transient: true, retryAfterMs };
    }
    if (!response.ok) throw new Error(`QA.army could not check the claim approval (${response.status})`);
    const approval = parseApproval(text);
    if (approval.status === "pending") return { transient: false };
    if (approval.registrationId !== registrationId) throw invalidResponse();
    return { transient: false, userCode: approval.userCode };
  }
}

type CheckResult =
  | { readonly transient: false; readonly userCode?: string }
  | { readonly transient: true; readonly retryAfterMs?: number };

type Approval =
  | { readonly status: "pending" }
  | { readonly status: "approved"; readonly registrationId: string; readonly userCode: string };

function parseApproval(text: string): Approval {
  let body: unknown;
  try {
    body = text.length <= maximumResponseCharacters ? JSON.parse(text) : undefined;
  } catch {
    throw invalidResponse();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidResponse();
  const value = body as Readonly<Record<string, unknown>>;
  if (value.status === "pending") return { status: "pending" };
  if (value.status !== "approved" || typeof value.registration_id !== "string"
    || typeof value.user_code !== "string" || !userCodePattern.test(value.user_code)) throw invalidResponse();
  return { status: "approved", registrationId: value.registration_id, userCode: value.user_code };
}

function parseRetryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === "") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1_000)) : undefined;
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function invalidResponse(): Error {
  return new Error("QA.army returned an invalid claim approval");
}
