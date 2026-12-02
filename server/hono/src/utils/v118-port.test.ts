import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Each probe runs against its own cwd/save, never the user's live database.
async function probe(mode: string, cwd: string) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "v118-port.probe.ts"), mode], {
    cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, RISU_UPDATE_CHECK: "false" },
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ mode, code, stderr: code ? stderr : "", stdout: code ? stdout : "" })
      .toEqual({ mode, code: 0, stderr: "", stdout: "" });
    return stdout;
  } finally {
    clearTimeout(timeout);
  }
}

for (const mode of ["snapshots", "import", "inlays", "jobs", "path-validation"]) {
  test(`v1.18 Hono: ${mode}`, async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "risu-hono-v118-"));
    try { await probe(mode, cwd); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 20_000);
}

test("v1.18 Hono: write lock survives a real process restart", async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "risu-hono-v118-session-"));
  try {
    await probe("session-write", cwd);
    await probe("session-read", cwd);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 40_000);

test("v1.18 Hono: SIGHUP flushes a pending save before exiting", async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "risu-hono-v118-shutdown-"));
  try {
    expect(await probe("shutdown-write", cwd)).toContain("Received SIGHUP, flushing pending data");
    await probe("shutdown-read", cwd);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 40_000);
