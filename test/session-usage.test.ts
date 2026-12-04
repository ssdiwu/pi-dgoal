import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("SessionManager persists audit replay usage across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dgoal-usage-"));
  try {
    const child = spawnSync(process.execPath, [join(import.meta.dir, "session-usage.fixture.mjs")], {
      cwd: dir,
      detached: process.platform !== "win32",
      env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" },
      encoding: "utf8",
      timeout: 40_000,
      killSignal: "SIGKILL",
    });
    if (child.status !== 0) {
      // A killed fixture cannot reap an auditor that was running when the timeout fired.
      if (process.platform !== "win32" && child.pid > 0) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      throw new Error([child.error?.message ?? `Fixture exited with ${child.signal ?? child.status}`, child.stdout, child.stderr].join("\n"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);
