import "dotenv/config";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localHardenedWorkerReady, runHardenedExecution } from "../server/lib/hardened-execution.js";

if (!await localHardenedWorkerReady()) throw new Error("The local gVisor worker is not ready.");
const root = await mkdtemp(join(tmpdir(), "coderevive-worker-live-"));

try {
  await mkdir(join(root, "fixture"));
  await writeFile(join(root, "fixture", "package.json"), JSON.stringify({
    name: "coderevive-worker-fixture",
    private: true,
    scripts: { build: "node -e \"console.log('build passed')\"", test: "node -e \"console.log('test passed')\"" },
  }));
  const result = await runHardenedExecution(root);
  console.log(JSON.stringify({ worker: result.worker, checks: result.checks.map((check) => ({ id: check.id, status: check.status, exitCode: check.exitCode })) }));
  if (!result.checks.some((check) => check.id === "build" && check.status === "passed") || !result.checks.some((check) => check.id === "test" && check.status === "passed")) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
