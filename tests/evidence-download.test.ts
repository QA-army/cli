// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VenkatApi } from "../src/api.js";
import { downloadEvidence, openEvidence } from "../src/evidence-download.js";

const evidenceId = `evd_${"a".repeat(32)}`;
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const expiresAt = () => new Date(Date.now() + 60_000).toISOString();
const capability = (overrides: Record<string, unknown> = {}) => ({
  url: "https://storage.example.test/artifact?sig=1", expires_at: expiresAt(), ...overrides,
});
const artifact = (content: Buffer, overrides: Record<string, unknown> = {}) => ({
  evidence_id: evidenceId, sha256: digest(content), byte_size: content.length,
  media_type: "text/plain", ...overrides,
});
const opened = (content: Buffer, overrides: Record<string, unknown> = {}, capabilityOverrides: Record<string, unknown> = {}) => ({
  evidence: artifact(content, overrides), capability: capability(capabilityOverrides),
});
const fakeApi = (value: unknown, fetchSigned?: unknown) => ({
  operation: vi.fn().mockResolvedValue(value),
  fetchSigned: fetchSigned ?? vi.fn(),
}) as unknown as VenkatApi;
const fakeFetch = (response: unknown) => vi.fn<typeof fetch>(async () => response as Response);

describe("evidence download", () => {
  let destination: string;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "qa-army-evidence-"));
    destination = join(directory, "artifact.log");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it("writes, verifies, and reports a private copy of the finalized artifact", async () => {
    const content = Buffer.from("evidence line one\n");
    vi.stubGlobal("fetch", fakeFetch(new Response(content)));
    const api = fakeApi(opened(content));
    await expect(downloadEvidence(api, evidenceId, destination)).resolves.toEqual({
      evidence_id: evidenceId, path: destination, byte_size: content.length, sha256: digest(content), verified: true,
    });
    expect(await readFile(destination)).toEqual(content);
    // Windows does not report POSIX modes for created files.
    if (process.platform !== "win32") expect((await stat(destination)).mode & 0o077).toBe(0);
    expect(api.operation).toHaveBeenCalledWith(`/v1/evidence/${evidenceId}/open`, "POST", {});
  });

  it("refuses to overwrite an existing file before any download starts", async () => {
    const content = Buffer.from("new");
    await writeFile(destination, "keep me");
    vi.stubGlobal("fetch", fakeFetch(new Response(content)));
    await expect(downloadEvidence(fakeApi(opened(content)), evidenceId, destination))
      .rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(destination, "utf8")).toBe("keep me");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never leaves partial bytes behind when the download fails verification", async () => {
    const claimed = Buffer.from("expected");
    const tampered = Buffer.from("expected-but-different");
    vi.stubGlobal("fetch", fakeFetch(new Response(Buffer.concat([tampered, Buffer.from("x")]))));
    await expect(downloadEvidence(fakeApi(opened(claimed)), evidenceId, destination))
      .rejects.toThrow("Evidence byte size does not match the finalized artifact");
    expect(await readFile(destination)).toEqual(Buffer.alloc(0));
  });

  it("reports an integrity failure when bytes match the size but not the digest", async () => {
    const claimed = Buffer.from("expected");
    vi.stubGlobal("fetch", fakeFetch(new Response(Buffer.from("tampered"))));
    await expect(downloadEvidence(fakeApi(opened(claimed)), evidenceId, destination))
      .rejects.toThrow("Evidence integrity verification failed");
    expect(await readFile(destination)).toEqual(Buffer.alloc(0));
  });

  it("asks for fresh access when the download request itself fails", async () => {
    const content = Buffer.from("content");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => { throw new TypeError("network down"); }));
    await expect(downloadEvidence(fakeApi(opened(content)), evidenceId, destination))
      .rejects.toThrow("Evidence download failed; request fresh access and retry");
    expect(await readFile(destination)).toEqual(Buffer.alloc(0));
  });

  it("reports a failed download when the storage response is not successful", async () => {
    const content = Buffer.from("content");
    vi.stubGlobal("fetch", fakeFetch(new Response("nope", { status: 403 })));
    await expect(downloadEvidence(fakeApi(opened(content)), evidenceId, destination))
      .rejects.toThrow("Evidence download failed");
    expect(await readFile(destination)).toEqual(Buffer.alloc(0));
  });

  it("hides unexpected failures behind a message that never repeats the capability URL", async () => {
    const content = Buffer.from("content");
    const response = new Response(content);
    vi.spyOn(response, "body", "get").mockReturnValue({
      [Symbol.asyncIterator]: () => ({
        next: async () => { throw new Error("stream reset"); },
      }),
    } as never);
    vi.stubGlobal("fetch", fakeFetch(response));
    await expect(downloadEvidence(fakeApi(opened(content)), evidenceId, destination)).rejects.toThrow(
      "Evidence download or integrity verification failed; no capability URL was retained",
    );
    expect(await readFile(destination)).toEqual(Buffer.alloc(0));
  });

  it.each([
    ["a missing artifact", { evidence: undefined }],
    ["another evidence id", opened(Buffer.from("x"), { evidence_id: `evd_${"b".repeat(32)}` })],
    ["an uppercase digest", opened(Buffer.from("x"), { sha256: "A".repeat(64) })],
    ["a negative size", opened(Buffer.from("x"), { byte_size: -1 })],
    ["a fractional size", opened(Buffer.from("x"), { byte_size: 1.5 })],
    ["a size past the download limit", opened(Buffer.from("x"), { byte_size: 128 * 1024 * 1024 + 1 })],
  ])("rejects %s before touching the file system", async (_label, value) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    await expect(downloadEvidence(fakeApi(value), evidenceId, destination))
      .rejects.toThrow("Evidence metadata is invalid or exceeds the 128 MiB download limit");
    expect(fetch).not.toHaveBeenCalled();
    expect(await readFile(destination, "utf8").catch(() => "absent")).toBe("absent");
  });

  it.each([
    ["an unparseable URL", { url: "not a url" }],
    ["an insecure URL", { url: "http://storage.example.test/artifact" }],
    ["a URL with embedded credentials", { url: "https://user:pass@storage.example.test/artifact" }],
    ["a URL with a fragment", { url: "https://storage.example.test/artifact#frag" }],
    ["an expired capability", { expires_at: new Date(Date.now() - 1_000).toISOString() }],
    ["a capability without an expiry", { expires_at: undefined }],
  ])("rejects %s without downloading", async (_label, capabilityOverrides) => {
    const content = Buffer.from("content");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
    const value = { evidence: artifact(content), capability: capability(capabilityOverrides) };
    await expect(downloadEvidence(fakeApi(value), evidenceId, destination)).rejects.toThrow(/Evidence access capability is invalid/);
    expect(fetch).not.toHaveBeenCalled();
    expect(await readFile(destination, "utf8").catch(() => "absent")).toBe("absent");
  });
});

describe("evidence open", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns verified text content for a small text artifact", async () => {
    const content = Buffer.from("# Trace\nline two\n");
    const fetchSigned = vi.fn(async () => new Response(content));
    const result = await openEvidence(fakeApi(opened(content), fetchSigned), evidenceId);
    expect(result).toMatchObject({ verified: true, content: "# Trace\nline two\n" });
    expect(fetchSigned).toHaveBeenCalledWith(
      new URL("https://storage.example.test/artifact?sig=1"), expect.any(AbortSignal),
    );
  });

  it("parses JSON artifacts but leaves NDJSON as text", async () => {
    const json = Buffer.from(JSON.stringify({ ok: true }));
    await expect(openEvidence(
      fakeApi(opened(json, { media_type: "application/json" }), vi.fn(async () => new Response(json))),
      evidenceId,
    )).resolves.toMatchObject({ verified: true, content: { ok: true } });
    const ndjson = Buffer.from('{"a":1}\n{"a":2}\n');
    await expect(openEvidence(
      fakeApi(opened(ndjson, { media_type: "application/x-ndjson" }), vi.fn(async () => new Response(ndjson))),
      evidenceId,
    )).resolves.toMatchObject({ verified: true, content: '{"a":1}\n{"a":2}\n' });
  });

  it("keeps malformed JSON as text instead of failing the command", async () => {
    const broken = Buffer.from("{not json");
    await expect(openEvidence(
      fakeApi(opened(broken, { media_type: "application/json" }), vi.fn(async () => new Response(broken))),
      evidenceId,
    )).resolves.toMatchObject({ verified: true, content: "{not json" });
  });

  it("points large or binary artifacts at the download command without fetching them", async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const fetchSigned = vi.fn();
    const result = await openEvidence(
      fakeApi(opened(binary, { media_type: "image/png" }), fetchSigned), evidenceId,
    );
    expect(result).toMatchObject({ verified: false, content: null });
    expect(result.message).toContain(`download with: qa-army evidence download --evidence ${evidenceId} --output <new-file>`);
    const large = Buffer.alloc(2 * 1024 * 1024 + 1, "a");
    await expect(openEvidence(
      fakeApi(opened(large, { media_type: "text/plain" }), fetchSigned), evidenceId,
    )).resolves.toMatchObject({ verified: false, content: null });
    expect(fetchSigned).not.toHaveBeenCalled();
  });

  it("reports a failed open when the signed fetch is unsuccessful", async () => {
    const content = Buffer.from("content");
    await expect(openEvidence(
      fakeApi(opened(content), vi.fn(async () => new Response("no", { status: 500 }))), evidenceId,
    )).rejects.toThrow("Evidence fetch failed");
  });

  it("reports an integrity failure when the fetched bytes differ from the finalized digest", async () => {
    const claimed = Buffer.from("claimed!");
    await expect(openEvidence(
      fakeApi(opened(claimed), vi.fn(async () => new Response(Buffer.from("tampered")))), evidenceId,
    )).rejects.toThrow("Evidence integrity verification failed");
  });

  it("hides unexpected fetch failures behind a message without the capability URL", async () => {
    const content = Buffer.from("content");
    await expect(openEvidence(
      fakeApi(opened(content), vi.fn(async () => { throw new TypeError("socket hang up"); })), evidenceId,
    )).rejects.toThrow("Evidence open or integrity verification failed; no capability URL was retained");
  });

  it("rejects invalid metadata", async () => {
    await expect(openEvidence(fakeApi({ evidence: undefined }), evidenceId)).rejects.toThrow("Evidence metadata is invalid");
    await expect(openEvidence(
      fakeApi(opened(Buffer.from("x"), { evidence_id: `evd_${"b".repeat(32)}` })), evidenceId,
    )).rejects.toThrow("Evidence metadata is invalid");
  });

  it("rejects an invalid or expired capability before fetching", async () => {
    const content = Buffer.from("content");
    const fetchSigned = vi.fn();
    await expect(openEvidence(
      fakeApi({ evidence: artifact(content), capability: capability({ url: "not a url" }) }, fetchSigned), evidenceId,
    )).rejects.toThrow("Evidence access capability is invalid");
    await expect(openEvidence(
      fakeApi({ evidence: artifact(content), capability: capability({ url: "http://storage.example.test/a" }) }, fetchSigned),
      evidenceId,
    )).rejects.toThrow("Evidence access capability is invalid or expired");
    await expect(openEvidence(
      fakeApi({ evidence: artifact(content), capability: capability({ expires_at: undefined }) }, fetchSigned), evidenceId,
    )).rejects.toThrow("Evidence access capability is invalid or expired");
    expect(fetchSigned).not.toHaveBeenCalled();
  });
});
