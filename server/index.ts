import "dotenv/config";
import { semanticContext, deleteSemanticData } from "./lib/semantic.js";
import { createPdfReport } from "./lib/pdf-report.js";
import cors from "cors";
import express from "express";
import multer from "multer";
import { createReadStream } from "node:fs";
import { mkdir, copyFile, rename, stat, access, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { extractSafely } from "./lib/extract.js";
import { analyzeProject } from "./lib/analyze.js";
import { listStoredProjects, loadProject, removeStoredProject, removeStoredProjectsForOwner, saveProject } from "./lib/store.js";
import { createUserStore, issueOAuthState, issueToken, requireUser, revokeSessionToken, verifyOAuthState, type AuthenticatedRequest } from "./lib/auth.js";
import { deliverPasswordReset } from "./lib/email.js";
import { createDatabase } from "./lib/database.js";
import { createEngineeringReport, type ReportProject } from "./lib/report.js";
import { createScanQueue } from "./lib/queue.js";
import { hardenedWorkerStatus } from "./lib/worker.js";
import { runHardenedExecution, type ExecutionResult } from "./lib/hardened-execution.js";
import { investigateFinding } from "./lib/investigate.js";
import { aiProviderStatus, investigateWithGemini } from "./lib/ai.js";
import { generateRepairWithGemini } from "./lib/ai.js";
import { redactSensitiveText, retrieveFindingContext } from "./lib/retrieval.js";
import { applyRepair, createRepairProposal, createRepairedArchive, generateRepairPatch, listRepairProposals, readRepairSource, recordRepairVerification, rejectRepair, rollbackRepair } from "./lib/repair.js";
import { createGitHubStore, githubConfigured } from "./lib/github.js";
import { downloadPublicGitHubArchive, validateRepositoryBranch } from "./lib/public-github.js";
import { listProjectFiles, readProjectFile } from "./lib/files.js";

const root = process.env.PROJECT_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const storageRoot = join(root, ".runtime", "projects");
const stagingRoot = join(root, ".runtime", "staging");
const accountRoot = join(root, ".runtime", "accounts");
let database = createDatabase();
// PostgreSQL is optional for local development. If its configured service is
// unavailable, retain the existing file-backed store rather than preventing the
// API (and static analysis) from starting at all.
if (database) {
  try { await database.initialize(); }
  catch (error) {
    await database.close().catch(() => undefined);
    if (process.env.NODE_ENV === "production") throw error;
    database = undefined;
  }
}
const accounts = createUserStore(accountRoot, database?.authPersistence);
const github = createGitHubStore(accountRoot);
const scanQueue = createScanQueue();
const dynamicScans = new Map<string, { projectId: string; ownerId: string; status: "active" | "completed" | "failed"; createdAt: number; result?: ExecutionResult; error?: string }>();
const aiRate = new Map<string, { count: number; expiresAt: number }>();
const app = express();
const upload = multer({
  dest: stagingRoot,
  limits: { fileSize: 500 * 1024 * 1024, files: 1 },
  fileFilter: (_request, file, callback) => {
    const isZip = file.originalname.toLowerCase().endsWith(".zip") || ["application/zip", "application/x-zip-compressed"].includes(file.mimetype);
    if (isZip) callback(null, true);
    else callback(new Error("Only ZIP project archives are accepted."));
  },
});

const allowedOrigins = new Set((process.env.CORS_ORIGINS ?? "http://localhost:5173,http://localhost:5174,http://127.0.0.1:5173,http://127.0.0.1:5174").split(",").map((origin) => origin.trim()).filter(Boolean));
app.use(cors({ origin: (origin, callback) => {
  if (!origin || allowedOrigins.has(origin)) callback(null, true);
  else callback(new Error("Origin is not allowed."));
} }));
app.use((_request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
app.use(express.json({ limit: "32kb" }));
app.get("/api/health", async (_request, response) => {
  const [db, redis, worker] = await Promise.all([database ? database.check() : Promise.resolve(false), scanQueue ? scanQueue.check() : Promise.resolve(false), hardenedWorkerStatus()]);
  response.json({ status: "ok", database: database ? db ? "healthy" : "unavailable" : "file-fallback", execution: worker.enabled ? "hardened-worker-configured" : "static-only", queue: scanQueue ? redis ? "healthy" : "unavailable" : "not-configured" });
});
const authRate = new Map<string, { count: number; expiresAt: number }>();
app.use("/api/auth", (request, response, next) => {
  const key = `${request.ip}:${request.method}:${request.path}`;
  const now = Date.now();
  const current = authRate.get(key);
  if (!current || current.expiresAt <= now) authRate.set(key, { count: 1, expiresAt: now + 15 * 60_000 });
  else if (++current.count > 15) return response.status(429).json({ error: "Too many authentication requests. Try again later." });
  if (authRate.size > 5000) for (const [entry, value] of authRate) if (value.expiresAt <= now) authRate.delete(entry);
  if (request.method === "POST" && request.path.replace(/\/$/, "") === "/logout") {
    void requireUser(request as AuthenticatedRequest, response, () => {
      const token = request.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (!token) return response.status(401).json({ error: "Authentication is required." });
      void revokeSessionToken(token).then(() => response.status(204).end()).catch(next);
    });
    return;
  }
  next();
});
app.get("/api/integrations", requireUser, async (request: AuthenticatedRequest, response) => response.json({ ai: await aiProviderStatus(), github: { configured: githubConfigured(), callbackUrl: process.env.GITHUB_CALLBACK_URL ?? null, ...(await github.status(request.user!.id)) }, worker: await hardenedWorkerStatus() }));
app.get("/api/auth/github/start", requireUser, (request: AuthenticatedRequest, response) => {
  if (!githubConfigured()) return response.status(503).json({ error: "GitHub OAuth is not configured." });
  const parameters = new URLSearchParams({ client_id: process.env.GITHUB_CLIENT_ID!, redirect_uri: process.env.GITHUB_CALLBACK_URL!, state: issueOAuthState(request.user!), scope: "read:user repo" });
  response.json({ authorizationUrl: `https://github.com/login/oauth/authorize?${parameters.toString()}` });
});
app.get("/api/auth/github/callback", async (request, response) => {
  try { const code = z.string().min(1).parse(request.query.code); const state = z.string().min(1).parse(request.query.state); const user = verifyOAuthState(state); await github.exchangeCode(code, user.id); response.redirect(`${process.env.APP_URL ?? "http://localhost:5174"}/?github=connected`); }
  catch { response.redirect(`${process.env.APP_URL ?? "http://localhost:5174"}/?github=failed`); }
});
app.get("/api/github/repositories", requireUser, async (request: AuthenticatedRequest, response, next) => { try { response.json(await github.repositories(request.user!.id)); } catch (error) { next(error); } });
app.get("/api/github/repositories/:owner/:repo/branches", requireUser, async (request: AuthenticatedRequest, response, next) => { try { response.json(await github.branches(request.user!.id, `${request.params.owner}/${request.params.repo}`)); } catch (error) { next(error); } });
const accountSchema = z.object({ email: z.string().email(), password: z.string().min(12).max(128) });
app.post("/api/auth/register", async (request, response, next) => { try { const input = accountSchema.parse(request.body); const user = await accounts.register(input.email, input.password); response.status(201).json({ user, token: issueToken(user) }); } catch (error) { next(error); } });
app.post("/api/auth/login", async (request, response, next) => { try { const input = accountSchema.parse(request.body); const user = await accounts.login(input.email, input.password); response.json({ user, token: issueToken(user) }); } catch (error) { if (error instanceof Error && error.message === "Invalid email or password.") response.status(401).json({ error: error.message }); else next(error); } });
app.put("/api/account/profile", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try {
    const input = z.object({ email: z.string().email(), password: z.string().min(12).max(128) }).parse(request.body);
    const user = await accounts.updateProfile(request.user!.id, input.email, input.password);
    response.json({ user, token: issueToken(user) });
  } catch (error) { next(error); }
});
app.delete("/api/account", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try {
    const input = z.object({ password: z.string().min(12).max(128) }).parse(request.body);
    const userId = request.user!.id;
    if (!await accounts.verifyPassword(userId, input.password)) return response.status(401).json({ error: "Password confirmation failed." });
    await deleteSemanticData(userId);
    if (database) await database.deleteProjects(userId);
    await removeStoredProjectsForOwner(storageRoot, userId);
    await github.disconnect(userId);
    await accounts.deleteAccount(userId, input.password);
    response.status(204).end();
  } catch (error) { next(error); }
});
app.post("/api/auth/password-reset/request", async (request, response, next) => { try { const input = z.object({ email: z.string().email() }).parse(request.body); const reset = await accounts.createPasswordReset(input.email); if (reset) await deliverPasswordReset(reset.email, reset.token); response.status(202).json({ message: "If an account exists for that address, a reset link has been sent." }); } catch (error) { next(error); } });
app.post("/api/auth/password-reset/confirm", async (request, response, next) => { try { const input = z.object({ token: z.string().min(20), password: z.string().min(12).max(128) }).parse(request.body); await accounts.resetPassword(input.token, input.password); response.status(204).end(); } catch (error) { next(error); } });
app.get("/api/projects/:projectId", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const projectId = String(request.params.projectId); const project = await loadProject(storageRoot, projectId) as { ownerId?: string }; if (project.ownerId !== request.user!.id || database && !await database.ownsProject(projectId, request.user!.id)) return response.status(404).json({ error: "Project not found." }); response.json(project); }
  catch { response.status(404).json({ error: "Project not found." }); }
});
async function ownedProject(request: AuthenticatedRequest) {
  const projectId = z.string().uuid().safeParse(request.params.projectId);
  if (!projectId.success) return undefined;
  const project = await loadProject(storageRoot, projectId.data) as ReportProject & { ownerId?: string };
  if (project.ownerId !== request.user!.id || database && !await database.ownsProject(projectId.data, request.user!.id)) return undefined;
  return project;
}
function consumeAiRequest(userId: string, response: express.Response) {
  const now = Date.now();
  const windowMs = 10 * 60_000;
  const limit = 6;
  const current = aiRate.get(userId);
  const entry = !current || current.expiresAt <= now
    ? { count: 1, expiresAt: now + windowMs }
    : { count: current.count + 1, expiresAt: current.expiresAt };
  aiRate.set(userId, entry);
  response.setHeader("RateLimit-Limit", String(limit));
  response.setHeader("RateLimit-Remaining", String(Math.max(0, limit - entry.count)));
  response.setHeader("RateLimit-Reset", String(Math.ceil(entry.expiresAt / 1000)));
  if (aiRate.size > 10_000) for (const [key, value] of aiRate) if (value.expiresAt <= now) aiRate.delete(key);
  if (entry.count <= limit) return true;
  response.setHeader("Retry-After", String(Math.max(1, Math.ceil((entry.expiresAt - now) / 1000))));
  response.status(429).json({ error: "AI request limit reached. Retry after the indicated cooldown; no provider request was sent." });
  return false;
}
app.get("/api/projects/:projectId/files", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); response.json(await listProjectFiles(join(storageRoot, project.projectId, "workspace"))); }
  catch (error) { response.status(400).json({ error: error instanceof Error ? error.message : "Could not list project files." }); }
});
app.get("/api/projects/:projectId/file", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); const path = z.string().min(1).parse(request.query.path); response.json(await readProjectFile(join(storageRoot, project.projectId, "workspace"), path)); }
  catch (error) { response.status(400).json({ error: error instanceof Error ? error.message : "Could not read project file." }); }
});
app.get("/api/projects/:projectId/report", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const repairs = await listRepairProposals(join(storageRoot, project.projectId));
    response.type("text/markdown").attachment(`${project.manifest.projectName.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase()}-engineering-report.md`).send(createEngineeringReport(project, repairs));
  } catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/report.pdf", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try {
    const project = await ownedProject(request);
    if (!project) return response.status(404).json({ error: "Project not found." });
    const repairs = await listRepairProposals(join(storageRoot, project.projectId));
    const pdf = await createPdfReport(project, repairs);
    response.type("application/pdf").attachment("engineering-report.pdf").send(pdf);
  } catch (error) { next(error); }
});
app.get("/api/projects/:projectId/report.json", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const snapshot = project as typeof project & { importedAt?: string; repository?: string; branch?: string; commit?: string };
    const repairs = await listRepairProposals(join(storageRoot, project.projectId));
    const report = {
      generatedAt: new Date().toISOString(),
      project: { id: snapshot.projectId, name: project.manifest.projectName, source: snapshot.source, importedAt: snapshot.importedAt ?? null, repository: snapshot.repository ?? null, branch: snapshot.branch ?? null, commit: snapshot.commit ?? null },
      status: snapshot.status,
      originalPreserved: snapshot.originalPreserved,
      scope: { mode: project.manifest.execution.mode, executionPerformed: project.manifest.execution.lastRun?.checks.some(c => (c.id === "build" || c.id === "test") && ["passed","failed"].includes(c.status)) ?? false, limitation: "Browser, load and active security checks are outside this run." },
      manifest: project.manifest,
      repairs: repairs.map(({ id, findingId, file, explanation, status, staticVerification, testSuggestions, createdAt, updatedAt }) => ({ id, findingId, file, explanation, status, staticVerification, testSuggestions, createdAt, updatedAt })),
    };
    response.type("application/json").attachment(`${project.manifest.projectName.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase()}-engineering-report.json`).json(report);
  } catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/export/original", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const archive = join(storageRoot, project.projectId, "original", "source.zip"); await access(archive);
    response.attachment(`${project.manifest.projectName.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase()}-original.zip`);
    response.type("application/zip");
    createReadStream(archive).on("error", () => { if (!response.headersSent) response.status(500).json({ error: "Could not read original archive." }); else response.end(); }).pipe(response);
  } catch { response.status(404).json({ error: "Original archive not found." }); }
});
app.get("/api/projects", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try { response.json(database ? await database.listProjects(request.user!.id) : await listStoredProjects(storageRoot, request.user!.id)); } catch (error) { next(error); }
});
app.delete("/api/projects/:projectId", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    await deleteSemanticData(request.user!.id, project.projectId);
    if (database) await database.deleteProject(project.projectId, request.user!.id);
    await removeStoredProject(storageRoot, project.projectId);
    response.status(204).end();
  } catch (error) { next(error); }
});
app.get("/api/projects/:projectId/findings", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); response.json(project.manifest.findings); }
  catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/doctor", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); response.json((project.manifest as typeof project.manifest & { doctor?: unknown }).doctor ?? { checks: [], summary: { pass: 0, warning: 0, blocked: 0 }, executionPerformed: false }); }
  catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/architecture", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); response.json((project.manifest as typeof project.manifest & { architecture?: unknown }).architecture ?? { nodes: [], edges: [] }); }
  catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/readiness", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const manifest = project.manifest as typeof project.manifest & { doctor?: { summary?: { pass: number; warning: number } } };
    response.json({ status: "insufficient_evidence", checks: [
      { id: "static-analysis", status: "completed", detail: `${project.manifest.findings.length} static finding(s) recorded.` },
      { id: "configuration", status: "completed", detail: `${manifest.doctor?.summary?.pass ?? 0} configuration check(s) passed; ${manifest.doctor?.summary?.warning ?? 0} warning(s).` },
      ...(((manifest as { execution?: { lastRun?: ExecutionResult } }).execution?.lastRun?.checks ?? []).filter((check) => check.id === "build" || check.id === "test").map((check) => ({ id: check.id, status: check.status, detail: check.detail }))),
      ...(!((manifest as { execution?: { lastRun?: ExecutionResult } }).execution?.lastRun) ? [{ id: "build", status: "not_run", detail: "Build commands have not run in the hardened worker." }, { id: "tests", status: "not_run", detail: "Project tests have not run in the hardened worker." }] : []),
      { id: "security-performance-browser", status: "not_run", detail: "Dedicated scanners and isolated browser/performance runners are not configured." },
    ] });
  } catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/findings.csv", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const quote = (value: unknown) => `"${String(value ?? "").replaceAll('"', '""')}"`;
    const rows = [["severity", "rule", "file", "line", "description", "evidence", "suggestion"], ...project.manifest.findings.map((finding) => [finding.severity, finding.rule, finding.file, finding.line, finding.description, finding.evidence, finding.suggestion])];
    response.type("text/csv").attachment("findings.csv").send(rows.map((row) => row.map(quote).join(",")).join("\r\n"));
  } catch { response.status(404).json({ error: "Project not found." }); }
});
app.get("/api/projects/:projectId/findings/:findingId/investigation", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); const finding = project?.manifest.findings.find((item) => item.id === request.params.findingId); if (!finding) return response.status(404).json({ error: "Finding not found." }); response.json(investigateFinding(finding)); }
  catch { response.status(404).json({ error: "Finding not found." }); }
});
app.post("/api/projects/:projectId/findings/:findingId/ai-investigation", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request);
    const finding = project?.manifest.findings.find((item) => item.id === request.params.findingId);
    if (!project || !finding) return response.status(404).json({ error: "Finding not found." });
    const input = z.object({ consent: z.literal(true) }).safeParse(request.body);
    if (!input.success) return response.status(400).json({ error: "Explicit consent to send redacted source context to the configured AI provider is required." });
    if (!consumeAiRequest(request.user!.id, response)) return;
    if (!(await aiProviderStatus()).configured) return response.status(503).json({ error: "AI provider is not configured or its local model is unavailable." });
    const workspace = join(storageRoot, project.projectId, "workspace");
    const { context, retrieval } = await semanticContext(workspace, request.user!.id, project.projectId, finding);
    response.json({ ...await investigateWithGemini({ finding: { ...finding, evidence: redactSensitiveText(finding.evidence) }, context, consent: true }), retrieval });
  } catch (error) { response.status(502).json({ error: error instanceof Error ? error.message : "AI investigation failed." }); }
});
app.post("/api/projects/:projectId/findings/:findingId/repairs", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request);
    const finding = project?.manifest.findings.find((item) => item.id === request.params.findingId);
    if (!project || !finding) return response.status(404).json({ error: "Finding not found." });
    const input = z.object({ consent: z.literal(true) }).safeParse(request.body);
    if (!input.success) return response.status(400).json({ error: "Explicit consent to send redacted source code to the configured AI provider is required." });
    if (!consumeAiRequest(request.user!.id, response)) return;
    if (!(await aiProviderStatus()).configured) return response.status(503).json({ error: "AI repair is unavailable because the provider or local model is not configured." });
    if (project.manifest.findings.some((item) => item.file === finding.file && item.rule === "possible-hardcoded-secret")) return response.status(409).json({ error: "AI repair is disabled for files with a possible hardcoded secret. Review and rotate the value before sharing this file." });
    const rawSource = await readRepairSource(join(storageRoot, project.projectId, "workspace"), finding.file);
    const source = redactSensitiveText(rawSource);
    if (source !== rawSource) return response.status(409).json({ error: "AI repair is disabled because secret-like source text would need redaction. Review the file manually." });
    const proposal = await generateRepairWithGemini({ finding: { ...finding, evidence: redactSensitiveText(finding.evidence) }, source, consent: true });
    const repair = await createRepairProposal(join(storageRoot, project.projectId), join(storageRoot, project.projectId, "workspace"), finding, proposal);
    response.status(201).json({ repair, fullyVerified: false });
  } catch (error) { response.status(502).json({ error: error instanceof Error ? error.message : "Could not generate a repair proposal." }); }
});
app.get("/api/projects/:projectId/repairs", requireUser, async (request: AuthenticatedRequest, response) => {
  try { const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." }); response.json(await listRepairProposals(join(storageRoot, project.projectId))); }
  catch { response.status(404).json({ error: "Project not found." }); }
});
app.post("/api/projects/:projectId/repairs/:repairId/approve", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const projectRoot = join(storageRoot, project.projectId), workspace = join(projectRoot, "workspace");
    const repairId = String(request.params.repairId);
    const result = await applyRepair(projectRoot, workspace, repairId, project.manifest.fileCount);
    let repair = result.repair;
    let manifest: typeof result.manifest & { execution: { mode: string; reason: string; lastRun?: ExecutionResult } } = result.manifest;
    let executionError: string | undefined;
    if (repair.status === "applied_unverified" && (await hardenedWorkerStatus()).enabled) {
      try {
        const execution = await runHardenedExecution(workspace);
        repair = await recordRepairVerification(projectRoot, repairId, execution);
        manifest = { ...manifest, execution: { mode: "hardened_gvisor", reason: "Approved repair build and test checks ran in the isolated Lima gVisor worker.", lastRun: execution } };
      } catch (error) { executionError = error instanceof Error ? error.message : "Repair verification worker failed."; }
    }
    const updated = { ...project, manifest, status: repair.status };
    await saveProject(storageRoot, project.projectId, updated);
    if (database) await database.saveProject({ projectId: project.projectId, ownerId: request.user!.id, source: updated.source, status: updated.status, name: manifest.projectName, manifest });
    response.json({ repair, fullyVerified: repair.status === "verified", manifest, executionError });
  } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Could not apply this repair." }); }
});
app.post("/api/projects/:projectId/repairs/:repairId/reject", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const repair = await rejectRepair(join(storageRoot, project.projectId), String(request.params.repairId));
    response.json({ repair });
  } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Could not reject this repair." }); }
});
app.post("/api/projects/:projectId/repairs/:repairId/rollback", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const projectRoot = join(storageRoot, project.projectId), workspace = join(projectRoot, "workspace");
    const repair = await rollbackRepair(projectRoot, workspace, String(request.params.repairId));
    const manifest = await analyzeProject(workspace, project.manifest.fileCount);
    const updated = { ...project, manifest, status: "repair_rolled_back" };
    await saveProject(storageRoot, project.projectId, updated);
    if (database) await database.saveProject({ projectId: project.projectId, ownerId: request.user!.id, source: updated.source, status: updated.status, name: manifest.projectName, manifest });
    response.json({ repair, manifest });
  } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Could not roll back this repair." }); }
});
app.get("/api/projects/:projectId/repairs/:repairId/patch", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const result = await generateRepairPatch(join(storageRoot, project.projectId), String(request.params.repairId));
    response.type("text/x-diff").attachment(`${result.repair.file.split("/").at(-1) ?? "repair"}.patch`).send(result.patch);
  } catch (error) { response.status(404).json({ error: error instanceof Error ? error.message : "Patch is not available." }); }
});
app.get("/api/projects/:projectId/export/repaired", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    const archive = await createRepairedArchive(join(storageRoot, project.projectId), join(storageRoot, project.projectId, "workspace"), project.manifest.projectName);
    response.type("application/zip").attachment(archive.split("/").at(-1) ?? "repaired-project.zip");
    createReadStream(archive).on("error", () => { if (!response.headersSent) response.status(500).json({ error: "Could not read repaired archive." }); else response.end(); }).pipe(response);
  } catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "No repaired archive is available." }); }
});
app.post("/api/projects/:projectId/scans", requireUser, async (request: AuthenticatedRequest, response, next) => {
  try {
    const input = z.object({ mode: z.enum(["static", "dynamic"]) }).parse(request.body);
    const project = await ownedProject(request); if (!project) return response.status(404).json({ error: "Project not found." });
    if (input.mode === "dynamic") {
      const worker = await hardenedWorkerStatus();
      if (!worker.enabled) return response.status(409).json({ error: worker.reason, status: "blocked" });
      const scanId = randomUUID(); dynamicScans.set(scanId, { projectId: project.projectId, ownerId: request.user!.id, status: "active", createdAt: Date.now() });
      void (async () => {
        try {
          const result = await runHardenedExecution(join(storageRoot, project.projectId, "workspace"));
          const current = await loadProject(storageRoot, project.projectId) as typeof project;
          const manifest = { ...current.manifest, execution: { mode: "hardened_gvisor", reason: "Build and test checks ran in the isolated Lima gVisor worker.", lastRun: result } };
          const updated = { ...current, manifest, status: "dynamic_checks_complete" };
          await saveProject(storageRoot, project.projectId, updated);
          if (database) await database.saveProject({ projectId: current.projectId, ownerId: request.user!.id, source: current.source, status: updated.status, name: manifest.projectName, manifest });
          dynamicScans.set(scanId, { projectId: project.projectId, ownerId: request.user!.id, status: "completed", createdAt: Date.now(), result });
        } catch (error) { dynamicScans.set(scanId, { projectId: project.projectId, ownerId: request.user!.id, status: "failed", createdAt: Date.now(), error: error instanceof Error ? error.message : "Dynamic worker failed." }); }
      })();
      return response.status(202).json({ scanId, status: "active", mode: input.mode });
    }
    if (!scanQueue) return response.status(503).json({ error: "Redis scan queue is unavailable.", status: "blocked" });
    const job = await scanQueue.queue.add("scan", { projectId: project.projectId, ownerId: request.user!.id, mode: input.mode }, { attempts: 1, removeOnComplete: 100, removeOnFail: 100 });
    response.status(202).json({ scanId: String(job.id), status: "queued", mode: input.mode });
  } catch (error) { next(error); }
});
app.get("/api/scans/:scanId", requireUser, async (request: AuthenticatedRequest, response) => {
  try {
    const dynamic = dynamicScans.get(String(request.params.scanId));
    if (dynamic) { if (dynamic.ownerId !== request.user!.id) return response.status(404).json({ error: "Scan not found." }); return response.json({ scanId: String(request.params.scanId), projectId: dynamic.projectId, mode: "dynamic", status: dynamic.status, result: dynamic.result, error: dynamic.error, createdAt: dynamic.createdAt }); }
    if (!scanQueue) return response.status(503).json({ error: "Redis scan queue is unavailable." });
    const job = await scanQueue.queue.getJob(String(request.params.scanId));
    if (!job || job.data.ownerId !== request.user!.id) return response.status(404).json({ error: "Scan not found." });
    response.json({ scanId: String(job.id), projectId: job.data.projectId, mode: job.data.mode, status: await job.getState(), progress: job.progress, result: job.returnvalue, error: job.failedReason || undefined, createdAt: job.timestamp, processedAt: job.processedOn, finishedAt: job.finishedOn });
  } catch (error) { response.status(503).json({ error: error instanceof Error ? error.message : "Could not read scan status." }); }
});

app.post("/api/projects/intake/archive", requireUser, upload.single("archive"), async (request: AuthenticatedRequest, response, next) => {
  let projectRoot: string | undefined;
  try {
    if (!request.file) return response.status(400).json({ error: "A ZIP archive is required." });
    if ((await stat(request.file.path)).size === 0) { await rm(request.file.path, { force: true }); return response.status(400).json({ error: "The uploaded archive is empty." }); }
    const projectId = randomUUID();
    projectRoot = join(storageRoot, projectId);
    const originalPath = join(projectRoot, "original", `source${extname(request.file.originalname) || ".zip"}`);
    const workingPath = join(projectRoot, "working", "source.zip");
    await mkdir(dirname(originalPath), { recursive: true });
    await mkdir(dirname(workingPath), { recursive: true });
    await rename(request.file.path, originalPath);
    await copyFile(originalPath, workingPath);
    const extraction = await extractSafely(workingPath, join(projectRoot, "workspace"));
    const manifest = await analyzeProject(join(projectRoot, "workspace"), extraction.fileCount);
    const project = { projectId, ownerId: request.user?.id, source: "archive", status: "static_analysis_complete", importedAt: new Date().toISOString(), originalPreserved: true, skippedSymbolicLinks: extraction.skippedSymbolicLinks, skippedIgnoredEntries: extraction.skippedIgnoredEntries, manifest };
    await saveProject(storageRoot, projectId, project);
    if (database && project.ownerId) await database.saveProject({ projectId, ownerId: project.ownerId, source: project.source, status: project.status, name: manifest.projectName, manifest });
    response.status(201).json(project);
  } catch (error) { if (request.file?.path) await rm(request.file.path, { force: true }).catch(() => undefined); if (projectRoot) await rm(projectRoot, { recursive: true, force: true }).catch(() => undefined); next(error); }
});

app.post("/api/projects/intake/repository", requireUser, async (request: AuthenticatedRequest, response, next) => {
  let projectRoot: string | undefined;
  try {
    const privateInput = z.object({ fullName: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), branch: z.string().min(1).max(255) }).safeParse(request.body);
    const publicInput = z.object({ repositoryUrl: z.string().url(), branch: z.string().min(1).max(255) }).safeParse(request.body);
    if (!privateInput.success && !publicInput.success) return response.status(400).json({ error: "Provide a selected authorized repository or an HTTPS public GitHub repository URL and branch." });
    let archive: Buffer;
    let repository: string;
    let branch: string;
    let commit: string | undefined;
    if (privateInput.success) {
      const value = privateInput.data;
      branch = validateRepositoryBranch(value.branch);
      repository = value.fullName;
      archive = await github.archive(request.user!.id, repository, branch);
      const details = await github.branches(request.user!.id, repository);
      commit = details.find((item) => item.name === branch)?.commit;
    } else if (publicInput.success) {
      const imported = await downloadPublicGitHubArchive(publicInput.data.repositoryUrl, publicInput.data.branch);
      repository = `${imported.owner}/${imported.repo}`;
      branch = imported.branch;
      commit = imported.commit;
      archive = imported.archive;
    } else return response.status(400).json({ error: "Invalid repository import request." });
    const projectId = randomUUID();
    projectRoot = join(storageRoot, projectId);
    const archivePath = join(projectRoot, "original", "source.zip");
    const workingPath = join(projectRoot, "working", "source.zip");
    await mkdir(dirname(archivePath), { recursive: true }); await mkdir(dirname(workingPath), { recursive: true });
    await writeFile(archivePath, archive); await copyFile(archivePath, workingPath);
    const extraction = await extractSafely(workingPath, join(projectRoot, "workspace"));
    const manifest = await analyzeProject(join(projectRoot, "workspace"), extraction.fileCount);
    const project = { projectId, ownerId: request.user!.id, source: "repository", repository, branch, importMode: privateInput.success ? "authorized" : "public", ...(commit ? { commit } : {}), status: "static_analysis_complete", importedAt: new Date().toISOString(), originalPreserved: true, skippedSymbolicLinks: extraction.skippedSymbolicLinks, skippedIgnoredEntries: extraction.skippedIgnoredEntries, manifest };
    await saveProject(storageRoot, projectId, project);
    if (database) await database.saveProject({ projectId, ownerId: request.user!.id, source: "repository", status: project.status, name: manifest.projectName, manifest });
    response.status(201).json(project);
  } catch (error) { if (projectRoot) await rm(projectRoot, { recursive: true, force: true }).catch(() => undefined); next(error); }
});

app.post("/api/projects/:projectId/resync", requireUser, async (request: AuthenticatedRequest, response, next) => {
  let temporaryRoot: string | undefined;
  try {
    const project = await ownedProject(request) as (ReportProject & { ownerId?: string; source: string; repository?: string; branch?: string; commit?: string; importMode?: "authorized" | "public" }) | undefined;
    if (!project) return response.status(404).json({ error: "Project not found." });
    if (project.source !== "repository" || !project.repository || !project.branch) return response.status(409).json({ error: "Only repository projects can be synchronized." });
    let archive: Buffer, commit: string | undefined;
    if (project.importMode === "authorized") {
      archive = await github.archive(request.user!.id, project.repository, project.branch);
      commit = (await github.branches(request.user!.id, project.repository)).find((item) => item.name === project.branch)?.commit;
    } else {
      const imported = await downloadPublicGitHubArchive(`https://github.com/${project.repository}`, project.branch);
      archive = imported.archive; commit = imported.commit;
    }
    const projectRoot = join(storageRoot, project.projectId);
    temporaryRoot = join(projectRoot, `resync-${randomUUID()}`);
    const temporaryArchive = join(temporaryRoot, "source.zip"), temporaryWorkspace = join(temporaryRoot, "workspace");
    await mkdir(temporaryRoot, { recursive: true }); await writeFile(temporaryArchive, archive);
    const extraction = await extractSafely(temporaryArchive, temporaryWorkspace);
    const manifest = await analyzeProject(temporaryWorkspace, extraction.fileCount);
    const workspace = join(projectRoot, "workspace"), previousWorkspace = join(projectRoot, `workspace-previous-${randomUUID()}`);
    const originalArchive = join(projectRoot, "original", "source.zip");
    const historyArchive = join(projectRoot, "original", `source-${(project.commit ?? project.importedAt).replace(/[^a-z0-9_-]+/gi, "-")}.zip`);
    await copyFile(originalArchive, historyArchive).catch(() => undefined);
    await rename(workspace, previousWorkspace); await rename(temporaryWorkspace, workspace);
    await writeFile(originalArchive, archive); await writeFile(join(projectRoot, "working", "source.zip"), archive);
    await rm(previousWorkspace, { recursive: true, force: true }); await rm(temporaryRoot, { recursive: true, force: true }); temporaryRoot = undefined;
    const updated = { ...project, ...(commit ? { commit } : {}), importedAt: new Date().toISOString(), status: "static_analysis_complete", skippedSymbolicLinks: extraction.skippedSymbolicLinks, skippedIgnoredEntries: extraction.skippedIgnoredEntries, manifest };
    await saveProject(storageRoot, project.projectId, updated);
    if (database) await database.saveProject({ projectId: project.projectId, ownerId: request.user!.id, source: updated.source, status: updated.status, name: manifest.projectName, manifest });
    response.json(updated);
  } catch (error) { if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined); next(error); }
});

if (process.env.NODE_ENV === "production") {
  app.use(express.static(join(root, "dist"), { index: false }));
  app.get("/{*path}", (request, response) => {
    if (request.path.startsWith("/api/")) return response.status(404).json({ error: "API route not found." });
    response.sendFile(join(root, "dist", "index.html"));
  });
}

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  response.status(400).json({ error: error instanceof Error ? error.message : "Unexpected project-intake error." });
});

await mkdir(stagingRoot, { recursive: true });
await mkdir(storageRoot, { recursive: true });
const port = Number(process.env.PORT ?? 3001);
app.listen(port, () => console.log(`CodeRevive intake API listening on http://localhost:${port}`));
