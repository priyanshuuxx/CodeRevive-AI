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
  // BullMQ emits connection failures as events. Keep the API available for
  // synchronous/static functionality when an optional local Redis service is down.
  queue.on("error", () => undefined);
  return { queue, async check() { try { return await Promise.race([queue.getJobCounts().then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000))]); } catch { return false; } } };
}
