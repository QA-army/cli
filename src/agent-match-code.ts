// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";

// No I, L, O or U, so the code reads the same on both screens.
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A short code shown by the agent and on the claim page, so a person can see that the link belongs
 * to their own agent. It is derived one way from the link's token and grants nothing. The claim page
 * derives it the same way; changing this breaks the comparison. */
export function agentMatchCode(claimAttemptToken: string): string {
  const digest = createHash("sha256").update(`qa-army.agent-match-code.v1:${claimAttemptToken}`, "utf8").digest();
  const code = [...digest.subarray(0, 6)].map((byte) => alphabet[byte & 31]).join("");
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}
