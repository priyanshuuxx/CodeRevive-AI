import "dotenv/config";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSemanticData, semanticContext } from "../server/lib/semantic.js";

const root = await mkdtemp(join(tmpdir(), "coderevive-rag-live-"));
const ownerId = `local-rag-owner-${Date.now()}`;
const projectId = `local-rag-project-${Date.now()}`;

try {
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "auth.ts"), 'export function authenticate(token: string) { if (!token) throw new Error("missing token"); return true; }\n');
  const result = await semanticContext(root, ownerId, projectId, {
    file: "src/auth.ts",
    line: 1,
    description: "authentication throws an error for a missing token",
    evidence: "missing token",
  });
  console.log(JSON.stringify({ retrieval: result.retrieval, contextFiles: result.context.map((item) => item.file) }));
  if (result.retrieval.mode !== "semantic") process.exitCode = 1;
} finally {
  await deleteSemanticData(ownerId, projectId).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
