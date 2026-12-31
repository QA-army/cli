// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { evidenceMetadata } from "../src/evidence-metadata.js";

const runId = `run_${"4".repeat(32)}`;
const artifact = (overrides: Record<string, unknown> = {}) => ({
  evidence_id: `evd_${"a".repeat(32)}`,
  run_id: runId,
  attempt: 1,
  replay_part: null,
  type: "console",
  media_type: "text/plain",
  sha256: "b".repeat(64),
  byte_size: 12,
  captured_at: "2026-12-30T00:00:00.000Z",
  ...overrides,
});

describe("finalized evidence metadata", () => {
  it("projects only public finalized fields and drops anything else the server sends", () => {
    const catalog = evidenceMetadata({
      evidence: [artifact({
        capability_url: "https://storage.example.test/signed?secret=1",
        download_url: "https://storage.example.test/other",
      })],
      next_cursor: "cursor",
    }, runId);
    expect(catalog).toEqual({
      evidence: [{
        evidence_id: `evd_${"a".repeat(32)}`,
        run_id: runId,
        attempt: 1,
        replay_part: null,
        type: "console",
        media_type: "text/plain",
        sha256: "b".repeat(64),
        byte_size: 12,
        captured_at: "2026-12-30T00:00:00.000Z",
      }],
    });
    expect(JSON.stringify(catalog)).not.toContain("storage.example.test");
  });

  it("accepts an empty catalog and a replay artifact with a media type it can play", () => {
    expect(evidenceMetadata({ evidence: [] }, runId)).toEqual({ evidence: [] });
    expect(evidenceMetadata({
      evidence: [artifact({ type: "replay", media_type: "video/webm", replay_part: 128 })],
    }, runId).evidence[0]).toMatchObject({ type: "replay", replay_part: 128 });
  });

  it("rejects a catalog that is not an object, is an array, or carries too many artifacts", () => {
    for (const value of [undefined, null, "evidence", 42, []]) {
      expect(() => evidenceMetadata(value, runId)).toThrow("QA.army returned invalid evidence metadata");
    }
    expect(() => evidenceMetadata({ evidence: "none" }, runId)).toThrow("QA.army returned an invalid evidence catalog");
    expect(() => evidenceMetadata({ evidence: new Array(513).fill(artifact()) }, runId))
      .toThrow("QA.army returned an invalid evidence catalog");
    expect(evidenceMetadata({ evidence: new Array(512).fill(artifact()) }, runId).evidence).toHaveLength(512);
  });

  it.each([
    ["a malformed evidence id", { evidence_id: "evd_short" }],
    ["an evidence id for another Run", { run_id: `run_${"5".repeat(32)}` }],
    ["a zero attempt", { attempt: 0 }],
    ["an attempt beyond the limit", { attempt: 101 }],
    ["a fractional attempt", { attempt: 1.5 }],
    ["an unknown artifact type", { type: "log" }],
    ["an empty media type", { media_type: "" }],
    ["an oversized media type", { media_type: "t".repeat(201) }],
    ["a non-string media type", { media_type: 7 }],
    ["an uppercase digest", { sha256: "B".repeat(64) }],
    ["a short digest", { sha256: "b".repeat(63) }],
    ["a negative byte size", { byte_size: -1 }],
    ["a fractional byte size", { byte_size: 1.5 }],
    ["an unparseable capture time", { captured_at: "not-a-date" }],
    ["a numeric capture time", { captured_at: 1767225600000 }],
    ["a replay without a part number", { type: "replay", media_type: "video/mp4", replay_part: undefined }],
    ["a replay with a part number past the limit", { type: "replay", media_type: "video/mp4", replay_part: 129 }],
    ["a replay with a non-video media type", { type: "replay", media_type: "text/plain", replay_part: 1 }],
    ["a non-replay artifact that claims a replay part", { replay_part: 2 }],
    ["an artifact that is not an object", "artifact"],
  ])("rejects %s", (_label, overrides) => {
    const item = overrides === "artifact" ? "artifact" : artifact(overrides as Record<string, unknown>);
    expect(() => evidenceMetadata({ evidence: [item] }, runId)).toThrow();
  });

  it("rejects one bad artifact even when the rest of the catalog is valid", () => {
    expect(() => evidenceMetadata({
      evidence: [artifact(), artifact({ evidence_id: `evd_${"b".repeat(31)}` })],
    }, runId)).toThrow("QA.army returned invalid evidence metadata");
  });
});
