import "dotenv/config";
import { Worker } from "bullmq";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { analyzeProject } from "./lib/analyze.js";
import { createDatabase } from "./lib/database.js";
import { loadProject, saveProject } from "./lib/store.js";
import type { ScanJob } from "./lib/queue.js";

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required to start the static scan worker.");
const root = process.env.PROJECT_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const storageRoot = join(root, ".runtime", "projects");
const database = createDatabase();
if (database) await database.initialize();
const worker = new Worker<ScanJob, { findings: number; analyzedSourceFiles: number }>("coderevive-scans", async (job) => {
  if (job.data.mode !== "static") throw new Error("This worker only handles static analysis. Dynamic execution requires an isolated attested worker service.");
  await job.updateProgress({ stage: "loading_project" });
  const project = await loadProject(storageRoot, job.data.projectId) as { projectId: string; ownerId?: string; source: string; status: string; manifest: { fileCount: number } };
  if (project.ownerId !== job.data.ownerId) throw new Error("Scan job project ownership could not be verified.");
  await job.updateProgress({ stage: "analyzing_source" });
  const manifest = await analyzeProject(join(storageRoot, job.data.projectId, "workspace"), project.manifest.fileCount);
  const updated = { ...project, manifest, status: "static_analysis_complete", rescannedAt: new Date().toISOString() };
  await saveProject(storageRoot, job.data.projectId, updated);
  if (database) await database.saveProject({ projectId: job.data.projectId, ownerId: job.data.ownerId, source: project.source, status: updated.status, name: manifest.projectName, manifest });
  return { findings: manifest.findings.length, analyzedSourceFiles: manifest.analyzedSourceFiles };
}, { connection: { url: redisUrl }, concurrency: 2 });

worker.on("completed", (job, result) => console.log(JSON.stringify({ event: "scan_completed", scanId: job.id, ...result })));
worker.on("failed", (job, error) => console.error(JSON.stringify({ event: "scan_failed", scanId: job?.id, message: error.message })));
const shutdown = async () => { await worker.close(); if (database) await database.close(); process.exit(0); };
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
console.log("CodeRevive static analysis worker started; uploaded scripts are never executed.");
