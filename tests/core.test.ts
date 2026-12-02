import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeProject } from "../server/lib/analyze.js";
import { inspectConfiguration } from "../server/lib/doctor.js";
import { createUserStore, issueToken, requireUser, revokeSessionToken, type AuthenticatedRequest } from "../server/lib/auth.js";
import { redactSensitiveText, retrieveFindingContext } from "../server/lib/retrieval.js";
import { sanitizeJsonForPostgres } from "../server/lib/database.js";
import { parsePublicGitHubUrl, validateRepositoryBranch } from "../server/lib/public-github.js";
import { applyRepair, createRepairProposal, createRepairedArchive, generateRepairPatch, recordRepairVerification, rejectRepair, rollbackRepair } from "../server/lib/repair.js";
import { listProjectFiles, readProjectFile } from "../server/lib/files.js";
import { extractSafely } from "../server/lib/extract.js";

test("database JSON sanitizer removes PostgreSQL-incompatible null characters", () => {
  const value = sanitizeJsonForPostgres({ evidence: "before\u0000after", nested: ["\u0000"] });
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes("\\u0000"));
  assert.ok(serialized.includes("before�after"));
});

test("archive intake skips links and generated folders while retaining source files", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-archive-"));
  try {
    const input = join(root, "input");
    const archive = join(root, "source.zip");
    const destination = join(root, "workspace");
    await mkdir(join(input, "src"), { recursive: true });
    await mkdir(join(input, "node_modules", "demo"), { recursive: true });
    await writeFile(join(input, "src", "index.ts"), "export const source = true;\n");
    await writeFile(join(input, "node_modules", "demo", "generated.js"), "module.exports = true;\n");
    await symlink("src/index.ts", join(input, "source-link.ts"));
    await promisify(execFile)("/usr/bin/zip", ["-qry", archive, "src", "node_modules", "source-link.ts"], { cwd: input });
    const result = await extractSafely(archive, destination);
    assert.equal(result.skippedSymbolicLinks, 1);
    assert.ok(result.skippedIgnoredEntries >= 1);
    assert.equal(await readFile(join(destination, "src", "index.ts"), "utf8"), "export const source = true;\n");
    await assert.rejects(() => stat(join(destination, "node_modules", "demo", "generated.js")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project file explorer excludes secrets and prevents traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-files-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "index.ts"), "export const ready = true;\n");
    await writeFile(join(root, ".env"), "SECRET=hidden\n");
    await writeFile(join(root, ".env.example"), "SECRET=replace-me\n");
    const files = await listProjectFiles(root);
    assert.deepEqual(files.map((file) => file.path), [".env.example", "src/index.ts"]);
    assert.match((await readProjectFile(root, "src/index.ts")).content, /ready/);
    await assert.rejects(() => readProjectFile(root, ".env"), /excluded/);
    await assert.rejects(() => readProjectFile(root, "../outside"), /outside/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("doctor reports an undocumented environment key without reading any secret value", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-doctor-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { typescript: "^5" } }));
    await writeFile(join(root, "src.ts"), "const key = process.env.PRIVATE_API_KEY;");
    await writeFile(join(root, ".env.example"), "PUBLIC_URL=http://localhost:5173\n");
    const result = await inspectConfiguration(root, { environmentVariables: ["PRIVATE_API_KEY"], scripts: { build: "vite build" }, dependencies: ["typescript"], files: ["package.json", "src.ts", ".env.example"] });
    const check = result.checks.find((item) => item.id === "environment-template");
    assert.equal(check?.status, "pass");
    assert.equal(check?.evidence, "PRIVATE_API_KEY");
    assert.ok(!JSON.stringify(result).includes("SECRET_VALUE"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project analysis resolves imports and reports missing local modules with file evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-analysis-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "fixture-app", scripts: { test: "vitest run" }, dependencies: { react: "^19" } }));
    await writeFile(join(root, "src", "main.ts"), "import { ok } from './utils';\nimport missing from './missing';\n// TODO: add integration test\nexport { ok, missing };");
    await writeFile(join(root, "src", "utils.ts"), "export const ok = true;\n");
    const result = await analyzeProject(root, 3);
    assert.equal(result.projectName, "fixture-app");
    assert.ok(result.architecture.edges.some((edge) => edge.from === "file:src/main.ts" && edge.to === "file:src/utils.ts"));
    assert.ok(result.findings.some((finding) => finding.rule === "unresolved-relative-import" && finding.file === "src/main.ts" && finding.line === 2));
    assert.ok(result.findings.some((finding) => finding.rule === "maintenance-marker" && finding.line === 3));
    assert.equal(result.doctor.executionPerformed, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project analysis reports compiler parser errors without executing imported code", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-syntax-"));
  try {
    await writeFile(join(root, "src.ts"), "export const value: string = ;\n");
    const result = await analyzeProject(root, 1);
    const diagnostic = result.findings.find((finding) => finding.rule === "typescript-parser-diagnostic");
    assert.ok(diagnostic);
    assert.equal(diagnostic.file, "src.ts");
    assert.equal(diagnostic.line, 1);
    assert.equal(diagnostic.confidence, "high");
    assert.equal(result.execution.mode, "static_only");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project analysis uses the TypeScript compiler for bounded type diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-typecheck-"));
  try {
    await writeFile(join(root, "src.ts"), 'export const count: number = "not a number";\n');
    const result = await analyzeProject(root, 1);
    const diagnostic = result.findings.find((finding) => finding.rule === "typescript-type-diagnostic");
    assert.ok(diagnostic);
    assert.equal(diagnostic.file, "src.ts");
    assert.equal(diagnostic.line, 1);
    assert.equal(result.compilerDiagnostics?.status, "completed");
    assert.equal(result.compilerDiagnostics?.checkedFiles, 1);
    assert.equal(result.execution.mode, "static_only");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("secret-like source values are redacted in evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-secret-"));
  try {
    await writeFile(join(root, "config.js"), 'const API_KEY = "this-is-a-sensitive-value-123";');
    const result = await analyzeProject(root, 1);
    assert.equal(result.findings.length, 1);
    assert.ok(result.findings[0].evidence.includes("[REDACTED]"));
    assert.ok(!result.findings[0].evidence.includes("this-is-a-sensitive-value-123"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("account deletion revokes already-issued bearer tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-auth-"));
  try {
    const users = createUserStore(root);
    const user = await users.register(`account-${Date.now()}@example.invalid`, "A-long-test-password-42!");
    const token = issueToken(user);
    const authorize = async () => {
      let status = 200;
      let continued = false;
      const request = { header: (name: string) => name.toLowerCase() === "authorization" ? `Bearer ${token}` : undefined } as AuthenticatedRequest;
      const response = { status: (code: number) => { status = code; return response; }, json: () => response } as unknown as Parameters<typeof requireUser>[1];
      await requireUser(request, response, () => { continued = true; });
      return { status, continued };
    };
    assert.deepEqual(await authorize(), { status: 200, continued: true });
    await assert.rejects(() => users.deleteAccount(user.id, "incorrect-password-123"), /Password confirmation failed/);
    await users.deleteAccount(user.id, "A-long-test-password-42!");
    assert.deepEqual(await authorize(), { status: 401, continued: false });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("profile email changes require the current password and preserve login with the new address", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-profile-"));
  try {
    const users = createUserStore(root);
    const user = await users.register(`profile-${Date.now()}@example.invalid`, "Profile-password-test-42!");
    await assert.rejects(() => users.updateProfile(user.id, "next@example.invalid", "wrong-password-000"), /Password confirmation failed/);
    assert.deepEqual(await users.updateProfile(user.id, "NEXT@example.invalid", "Profile-password-test-42!"), { id: user.id, email: "next@example.invalid" });
    await assert.rejects(() => users.login(user.email, "Profile-password-test-42!"), /Invalid email or password/);
    assert.deepEqual(await users.login("next@example.invalid", "Profile-password-test-42!"), { id: user.id, email: "next@example.invalid" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("signing out revokes only the current bearer token", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-logout-"));
  try {
    createUserStore(root);
    const user = { id: "logout-user", email: "logout@example.invalid" };
    const token = issueToken(user);
    const authorize = async (value: string) => {
      let status = 200;
      let continued = false;
      const request = { header: (name: string) => name.toLowerCase() === "authorization" ? `Bearer ${value}` : undefined } as AuthenticatedRequest;
      const response = { status: (code: number) => { status = code; return response; }, json: () => response } as unknown as Parameters<typeof requireUser>[1];
      await requireUser(request, response, () => { continued = true; });
      return { status, continued };
    };
    assert.deepEqual(await authorize(token), { status: 200, continued: true });
    await revokeSessionToken(token);
    assert.deepEqual(await authorize(token), { status: 401, continued: false });
    assert.deepEqual(await authorize(issueToken(user)), { status: 200, continued: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AI context retrieval excludes environment files and redacts credential-like source lines", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-rag-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "auth.ts"), 'export const API_KEY = "not-for-provider-111222";\nthrow new Error("auth failure");\n');
    await writeFile(join(root, ".env"), "GEMINI_API_KEY=private-env-value\n");
    const context = await retrieveFindingContext(root, { file: "src/auth.ts", line: 2, description: "auth failure", evidence: "throw error" });
    assert.ok(context.some((item) => item.file === "src/auth.ts"));
    const combined = JSON.stringify(context);
    assert.ok(combined.includes("[REDACTED]"));
    assert.ok(!combined.includes("not-for-provider-111222"));
    assert.ok(!combined.includes("private-env-value"));
    assert.ok(!redactSensitiveText("// TODO API_KEY=secret-value-12345").includes("secret-value-12345"));
    assert.ok(redactSensitiveText("-----BEGIN PRIVATE KEY-----").includes("REDACTED"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("public repository intake only accepts HTTPS GitHub repository URLs and safe branch names", () => {
  assert.deepEqual(parsePublicGitHubUrl("https://github.com/example/project.git"), { owner: "example", repo: "project" });
  assert.throws(() => parsePublicGitHubUrl("https://github.com.attacker.invalid/example/project"), /github.com/);
  assert.throws(() => parsePublicGitHubUrl("http://github.com/example/project"), /HTTPS/);
  assert.throws(() => parsePublicGitHubUrl("https://github.com/example/project/tree/main"), /form/);
  assert.equal(validateRepositoryBranch("feature/new-check"), "feature/new-check");
  assert.throws(() => validateRepositoryBranch("../../private"), /valid branch/);
  assert.throws(() => validateRepositoryBranch("feature//branch"), /valid branch/);
});

test("project manifest detects common entry points, package managers, and database models", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-manifest-"));
  try {
    await mkdir(join(root, "src"));
    await mkdir(join(root, "prisma"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "manifest-fixture", dependencies: { react: "1", pg: "1" } }));
    await writeFile(join(root, "package-lock.json"), "{}");
    await writeFile(join(root, "src", "main.tsx"), "export const app = true;\n");
    await writeFile(join(root, "prisma", "schema.prisma"), "model Account {\n id String @id\n}\nmodel EventLog {\n id String @id\n}\n");
    const manifest = await analyzeProject(root, 4);
    assert.deepEqual(manifest.packageManagers, ["npm"]);
    assert.ok(manifest.entryPoints.includes("src/main.tsx"));
    assert.deepEqual(manifest.databaseModels, ["Account", "EventLog"]);
    assert.ok(manifest.frameworks.includes("PostgreSQL"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("architecture reports a cycle only when resolved source imports form a cycle", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-cycle-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "alpha.ts"), "import './beta';\nexport const alpha = true;\n");
    await writeFile(join(root, "src", "beta.ts"), "import './alpha';\nexport const beta = true;\n");
    await writeFile(join(root, "src", "independent.ts"), "export const isolated = true;\n");
    const manifest = await analyzeProject(root, 3);
    assert.equal(manifest.architecture.cycles?.length, 1);
    assert.deepEqual(new Set(manifest.architecture.cycles?.[0]), new Set(["src/alpha.ts", "src/beta.ts"]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("static security heuristics flag review-needed dangerous sinks and keep suspicion explicit", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-security-"));
  try {
    await writeFile(join(root, "risky.js"), "eval(userInput); element.innerHTML = userInput; execSync(command);\n");
    const manifest = await analyzeProject(root, 1);
    const rules = new Set(manifest.findings.map((finding) => finding.rule));
    assert.ok(rules.has("dynamic-code-evaluation"));
    assert.ok(rules.has("dom-html-injection-sink"));
    assert.ok(rules.has("shell-command-execution"));
    assert.ok(manifest.findings.filter((finding) => rules.has(finding.rule)).every((finding) => finding.confidence === "medium"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("repair proposals apply only to the working copy, check syntax, export safely, and roll back", async () => {
  const root = await mkdtemp(join(tmpdir(), "coderevive-repair-"));
  const projectRoot = join(root, "project");
  const workspace = join(projectRoot, "workspace");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "src.ts"), "export const value: string = ;\n");
    await writeFile(join(workspace, ".env"), "PRIVATE_KEY=must-not-export\n");
    await writeFile(join(workspace, ".env.example"), "PUBLIC_URL=http://localhost\n");
    const manifest = await analyzeProject(workspace, 3);
    const finding = manifest.findings.find((item) => item.rule === "typescript-parser-diagnostic");
    assert.ok(finding);
    const repair = await createRepairProposal(projectRoot, workspace, finding, { file: "src.ts", replacement: "export const value: string = \"ok\";\n", explanation: "Complete the missing string initializer.", testSuggestions: ["Run the TypeScript build."] });
    const applied = await applyRepair(projectRoot, workspace, repair.id, 3);
    assert.equal(applied.repair.status, "applied_unverified");
    assert.equal(applied.repair.staticVerification?.status, "passed");
    assert.match(await readFile(join(workspace, "src.ts"), "utf8"), /"ok"/);
    const verified = await recordRepairVerification(projectRoot, repair.id, {
      worker: "lima-gvisor", snapshot: "fixture", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      sandbox: { runtime: "runsc", network: "none", user: "node", readOnlyRoot: true, memory: "768m", cpu: 1, processLimit: 128 },
      checks: [{ id: "archive", status: "passed", detail: "unpacked" }, { id: "dependency-install", status: "skipped", detail: "none" }, { id: "build", status: "passed", detail: "built" }, { id: "test", status: "passed", detail: "tested" }],
    });
    assert.equal(verified.status, "verified");
    const patch = await generateRepairPatch(projectRoot, repair.id);
    assert.match(patch.patch, /^--- a\/src\.ts/m);
    assert.match(patch.patch, /^\+export const value/m);
    const archive = await createRepairedArchive(projectRoot, workspace, "fixture-project");
    assert.ok((await stat(archive)).size > 22);
    const listing = await promisify(execFile)("/usr/bin/unzip", ["-Z1", archive]);
    assert.match(listing.stdout, /\.env\.example/);
    assert.doesNotMatch(listing.stdout, /(^|\/)\.env\n/);
    const rolledBack = await rollbackRepair(projectRoot, workspace, repair.id);
    assert.equal(rolledBack.status, "rolled_back");
    assert.match(await readFile(join(workspace, "src.ts"), "utf8"), / = ;/);
    const rejectedProposal = await createRepairProposal(projectRoot, workspace, finding, { file: "src.ts", replacement: "export const value: string = \"different\";\n", explanation: "Alternative proposal.", testSuggestions: [] });
    const beforeRejection = await readFile(join(workspace, "src.ts"), "utf8");
    const rejected = await rejectRepair(projectRoot, rejectedProposal.id);
    assert.equal(rejected.status, "rejected");
    assert.equal(await readFile(join(workspace, "src.ts"), "utf8"), beforeRejection);
    await assert.rejects(() => applyRepair(projectRoot, workspace, rejectedProposal.id, 3), /pending proposal/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
