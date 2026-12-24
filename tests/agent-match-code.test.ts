// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { agentMatchCode } from "../src/agent-match-code.js";

describe("agent match code", () => {
  it("matches the code the claim page shows for the same link", () => {
    // The claim page tests pin the same token to the same code.
    expect(agentMatchCode(`cat_${"A".repeat(24)}_-B6G8`)).toBe("12C-G8Y");
  });

  it("differs for another link", () => {
    expect(agentMatchCode(`cat_${"B".repeat(24)}_-B6G8`)).not.toBe("12C-G8Y");
  });
});
