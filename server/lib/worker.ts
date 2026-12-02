import { localHardenedWorkerReady } from "./hardened-execution.js";

/** A dynamic scan may only run in a separately deployed, attested hardened worker. */
export async function hardenedWorkerStatus() {
  if (process.env.HARDENED_WORKER_INSTANCE) {
    const ready = await localHardenedWorkerReady();
    return ready
      ? { enabled: true, configured: true, local: true, reason: "Local Lima VM with gVisor is available for bounded build and test checks." } as const
      : { enabled: false, configured: true, local: true, reason: "Local gVisor worker is configured but unavailable." } as const;
  }
  const url = process.env.HARDENED_WORKER_URL;
  const attestation = process.env.HARDENED_WORKER_ATTESTATION;
  if (!url || !attestation) return { enabled: false, configured: false, reason: "No hardened worker URL and attestation are configured. Dynamic execution is blocked." } as const;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return { enabled: false, configured: false, reason: "The hardened worker must use HTTPS." } as const;
    return { enabled: false, configured: true, reason: "A remote worker URL is configured, but the remote execution adapter is not implemented." } as const;
  } catch { return { enabled: false, configured: false, reason: "The hardened worker URL is invalid." } as const; }
}
