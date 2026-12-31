// SPDX-License-Identifier: MIT
import { chmod, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAgentCredentialLock } from "../src/agent-credential-lock.js";

const home = vi.hoisted(() => ({ value: "" }));
const fsState = vi.hoisted(() => ({ markerAlwaysBusy: false }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => home.value,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (fsState.markerAlwaysBusy && String(args[0]).endsWith("agent-identity.lock")) {
        throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
      }
      return actual.open(...args);
    },
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (fsState.markerAlwaysBusy) {
        throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
      }
      return actual.mkdir(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (fsState.markerAlwaysBusy) {
        return {
          isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid?.(),
        } as Awaited<ReturnType<typeof actual.lstat>>;
      }
      return actual.lstat(...args);
    },
  };
});

const lockDirectory = () => join(home.value, ".qa-army-auth-lock");
const lockFile = () => join(lockDirectory(), "agent-identity.lock");
const exists = async (path: string) => stat(path).then(() => true, () => false);
// Windows does not expose POSIX modes and the lock intentionally skips that check there.
const posix = process.platform !== "win32";

describe("native agent credential lock", () => {
  beforeEach(async () => {
    home.value = await mkdtemp(join(tmpdir(), "qa-army-lock-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(home.value, { recursive: true, force: true });
  });

  it("creates a private lock directory, holds the marker only while working, and returns the result", async () => {
    const seen: boolean[] = [];
    await expect(withAgentCredentialLock(async () => {
      const marker = await stat(lockFile());
      seen.push((marker.mode & 0o077) === 0);
      return "finished";
    })).resolves.toBe("finished");
    if (posix) {
      expect(seen).toEqual([true]);
      expect((await stat(lockDirectory())).mode & 0o077).toBe(0);
    }
    expect(await exists(lockFile())).toBe(false);
  });

  it("releases the marker when the work fails so a later attempt can acquire the lock", async () => {
    await expect(withAgentCredentialLock(async () => {
      throw new Error("keyring write failed");
    })).rejects.toThrow("keyring write failed");
    expect(await exists(lockFile())).toBe(false);
    await expect(withAgentCredentialLock(async () => "retried")).resolves.toBe("retried");
  });

  it.skipIf(!posix).each([0o750, 0o705, 0o700 | 0o007])("rejects a lock directory other users can reach (mode %s)", async (mode) => {
    await mkdir(lockDirectory(), { mode: 0o700 });
    await chmod(lockDirectory(), mode);
    const work = vi.fn(async () => "unreachable");
    await expect(withAgentCredentialLock(work)).rejects.toThrow(
      "The native agent refresh lock directory must be private and owned by the current user",
    );
    expect(work).not.toHaveBeenCalled();
  });

  it.skipIf(!posix)("rejects a symlinked lock directory instead of trusting its target", async () => {
    const target = join(home.value, "elsewhere");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, lockDirectory());
    const work = vi.fn(async () => "unreachable");
    await expect(withAgentCredentialLock(work)).rejects.toThrow(
      "The native agent refresh lock directory must be private and owned by the current user",
    );
    expect(work).not.toHaveBeenCalled();
  });

  it("reports an unavailable lock when the lock directory cannot be created", async () => {
    home.value = join(home.value, "missing-parent");
    await expect(withAgentCredentialLock(async () => "unreachable")).rejects.toThrow(
      "The native agent refresh lock is unavailable",
    );
  });

  it("gives up with recovery instructions when another process never releases the marker", async () => {
    vi.useFakeTimers();
    fsState.markerAlwaysBusy = true;
    const work = vi.fn(async () => "unreachable");
    const outcome = withAgentCredentialLock(work).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(30_100);
    expect(await outcome).toBe(
      "Agent authentication is busy. Close other QA.army CLI/MCP processes and retry. "
      + "If a process crashed, remove only ~/.qa-army-auth-lock/agent-identity.lock after confirming none remain.",
    );
    expect(work).not.toHaveBeenCalled();
    fsState.markerAlwaysBusy = false;
  });
});
