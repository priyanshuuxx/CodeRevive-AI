import { Queue } from "bullmq";

export type ScanJob = { projectId: string; ownerId: string; mode: "static" | "dynamic" };

/**
 * Queue creation is opt-in. Without REDIS_URL, static analysis remains synchronous
 * and dynamic execution is disabled rather than falling back to an unsafe host runner.
 */
export function createScanQueue() {
  const connection = process.env.REDIS_URL;
  if (!connection) return undefined;
  const queue = new Queue<ScanJob>("coderevive-scans", { connection: { url: connection } });
  return { queue, async check() { try { await queue.getJobCounts(); return true; } catch { return false; } } };
}
