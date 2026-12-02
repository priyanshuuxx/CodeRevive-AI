import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { analyzeProject } from "./analyze.js";
import type { ExecutionResult } from "./hardened-execution.js";

type RepairFinding = { id: string; file: string; rule: string; severity: string; line: number; description: string; evidence: string; suggestion: string; confidence: string };

export type RepairRecord = {
  id: string;
  findingId: string;
  file: string;
  explanation: string;
  testSuggestions: string[];
  originalSha256: string;
  original: string;
  replacement: string;
  status: "proposed" | "rejected" | "applied_unverified" | "verified" | "verification_failed" | "rolled_back";
  staticVerification?: { status: "passed" | "failed"; detail: string };
  runtimeVerification?: ExecutionResult;
  createdAt: string;
  updatedAt: string;
};

function safeSourcePath(workspace: string, file: string) {
  const target = resolve(workspace, file);
  const rel = relative(workspace, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep)) throw new Error("Repair file path is outside the project workspace.");
  return target;
}
export async function readRepairSource(workspace: string, file: string) {
  const target = safeSourcePath(workspace, file);
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 100_000) throw new Error("The affected file is not eligible for AI repair.");
  return readFile(target, "utf8");
}
const recordPath = (projectRoot: string, id: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid repair ID.");
  return resolve(projectRoot, "repairs", id, "repair.json");
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export async function createRepairProposal(projectRoot: string, workspace: string, finding: RepairFinding, proposal: { file: string; replacement: string; explanation: string; testSuggestions: string[] }) {
  if (proposal.file !== finding.file) throw new Error("A repair may only target the finding's affected file.");
  const target = safeSourcePath(workspace, proposal.file);
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 120_000) throw new Error("The affected file is not eligible for repair.");
  const original = await readFile(target, "utf8");
  const now = new Date().toISOString();
  const record: RepairRecord = { id: randomUUID(), findingId: finding.id, file: proposal.file, explanation: proposal.explanation, testSuggestions: proposal.testSuggestions, originalSha256: hash(original), original, replacement: proposal.replacement, status: "proposed", createdAt: now, updatedAt: now };
  const path = recordPath(projectRoot, record.id);
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  return record;
}

export async function listRepairProposals(projectRoot: string) {
  const root = resolve(projectRoot, "repairs");
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  const records: RepairRecord[] = [];
  for (const entry of dirs) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name)) continue;
    try { records.push(JSON.parse(await readFile(recordPath(projectRoot, entry.name), "utf8")) as RepairRecord); } catch { /* ignore incomplete records */ }
  }
  return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function saveRecord(projectRoot: string, repair: RepairRecord) {
  repair.updatedAt = new Date().toISOString();
  await writeFile(recordPath(projectRoot, repair.id), JSON.stringify(repair), { mode: 0o600 });
}

export async function applyRepair(projectRoot: string, workspace: string, repairId: string, projectFileCount: number) {
  const repair = JSON.parse(await readFile(recordPath(projectRoot, repairId), "utf8")) as RepairRecord;
  if (repair.status !== "proposed") throw new Error("Only a pending proposal can be applied.");
  const target = safeSourcePath(workspace, repair.file);
  const before = await readFile(target, "utf8");
  if (hash(before) !== repair.originalSha256) throw new Error("The affected file changed after this proposal. Generate a fresh proposal.");
  const backupPath = resolve(projectRoot, "repairs", repair.id, "rollback.txt");
  await writeFile(backupPath, before, { mode: 0o600 });
  const temporary = `${target}.coderevive-${repair.id}.tmp`;
  try {
    await writeFile(temporary, repair.replacement, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
    const manifest = await analyzeProject(workspace, projectFileCount);
    const parserErrors = manifest.findings.filter((item) => item.rule === "typescript-parser-diagnostic" && item.file === repair.file).length;
    const originalAst = ts.createSourceFile(repair.file, repair.original, ts.ScriptTarget.Latest, true);
    const originalParserErrors = (originalAst as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length;
    if (parserErrors > originalParserErrors) {
      await writeFile(temporary, before, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
      repair.status = "verification_failed";
      repair.staticVerification = { status: "failed", detail: `The replacement introduced ${parserErrors - originalParserErrors} additional parser error(s). The original workspace file was restored.` };
      return { repair: await saveAndReturn(projectRoot, repair), manifest: await analyzeProject(workspace, projectFileCount) };
    } else {
      repair.status = "applied_unverified";
      repair.staticVerification = { status: "passed", detail: "No additional parser errors were detected in the changed file. Project build, test, browser, and runtime regression checks were not run." };
    }
    await saveRecord(projectRoot, repair);
    return { repair, manifest };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    const current = await readFile(target, "utf8").catch(() => undefined);
    if (current !== before) { await writeFile(temporary, before, { mode: 0o600, flag: "w" }).catch(() => undefined); await rename(temporary, target).catch(() => undefined); }
    throw error;
  }
}

async function saveAndReturn(projectRoot: string, repair: RepairRecord) { await saveRecord(projectRoot, repair); return repair; }

export async function rejectRepair(projectRoot: string, repairId: string) {
  const repair = JSON.parse(await readFile(recordPath(projectRoot, repairId), "utf8")) as RepairRecord;
  if (repair.status !== "proposed") throw new Error("Only a pending proposal can be rejected.");
  repair.status = "rejected";
  await saveRecord(projectRoot, repair);
  return repair;
}

export async function recordRepairVerification(projectRoot: string, repairId: string, result: ExecutionResult) {
  const repair = JSON.parse(await readFile(recordPath(projectRoot, repairId), "utf8")) as RepairRecord;
  if (repair.status !== "applied_unverified") throw new Error("Only an applied repair can be verified.");
  const executed = result.checks.filter((check) => (check.id === "build" || check.id === "test") && (check.status === "passed" || check.status === "failed"));
  const dependencyBlocked = result.checks.some((check) => check.id === "dependency-install" && check.status === "blocked");
  repair.runtimeVerification = result;
  if (executed.some((check) => check.status === "failed")) repair.status = "verification_failed";
  else if (executed.length > 0 && !dependencyBlocked && executed.every((check) => check.status === "passed")) repair.status = "verified";
  await saveRecord(projectRoot, repair);
  return repair;
}

export async function rollbackRepair(projectRoot: string, workspace: string, repairId: string) {
  const repair = JSON.parse(await readFile(recordPath(projectRoot, repairId), "utf8")) as RepairRecord;
  if (repair.status !== "applied_unverified" && repair.status !== "verified" && repair.status !== "verification_failed") throw new Error("Only an applied repair can be rolled back.");
  const target = safeSourcePath(workspace, repair.file);
  const backup = await readFile(resolve(projectRoot, "repairs", repair.id, "rollback.txt"), "utf8");
  await writeFile(`${target}.coderevive-rollback.tmp`, backup, { mode: 0o600 });
  await rename(`${target}.coderevive-rollback.tmp`, target);
  repair.status = "rolled_back";
  await saveRecord(projectRoot, repair);
  return repair;
}

export async function generateRepairPatch(projectRoot: string, repairId: string) {
  const repair = JSON.parse(await readFile(recordPath(projectRoot, repairId), "utf8")) as RepairRecord;
  const folder = resolve(projectRoot, "repairs", repair.id);
  const originalPath = resolve(folder, "patch-original.txt"), replacementPath = resolve(folder, "patch-replacement.txt");
  await writeFile(originalPath, repair.original, { mode: 0o600 });
  await writeFile(replacementPath, repair.replacement, { mode: 0o600 });
  const label = repair.file.replace(/[\r\n]/g, "_");
  return new Promise<{ repair: RepairRecord; patch: string }>((resolvePromise, reject) => {
    const child = spawn("/usr/bin/diff", ["-u", "-L", `a/${label}`, "-L", `b/${label}`, originalPath, replacementPath], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "", errorOutput = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (part: string) => { output = (output + part).slice(-400_000); });
    child.stderr.on("data", (part: string) => { errorOutput = (errorOutput + part).slice(-2_000); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 || code === 1 ? resolvePromise({ repair, patch: output }) : reject(new Error(`Patch generation failed${errorOutput ? `: ${errorOutput}` : "."}`)));
  });
}

async function copyProjectFiles(source: string, destination: string) {
  await mkdir(destination, { recursive: true });
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (item.isSymbolicLink() || item.name === "node_modules" || item.name === ".git") continue;
    if (item.name === ".env" || item.name.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(item.name)) continue;
    const from = resolve(source, item.name), to = resolve(destination, item.name);
    if (item.isDirectory()) await copyProjectFiles(from, to);
    else if (item.isFile()) await copyFile(from, to);
  }
}

export async function createRepairedArchive(projectRoot: string, workspace: string, projectName: string) {
  const records = await listRepairProposals(projectRoot);
  if (!records.some((repair) => repair.status === "applied_unverified" || repair.status === "verified")) throw new Error("No applied repair is available to export.");
  const artifacts = resolve(projectRoot, "artifacts");
  const stage = resolve(artifacts, "repaired-project");
  const archive = resolve(artifacts, `${basename(projectName).replace(/[^a-z0-9_-]+/gi, "-").toLowerCase()}-repaired.zip`);
  await rm(stage, { recursive: true, force: true });
  await mkdir(artifacts, { recursive: true });
  await copyProjectFiles(workspace, stage);
  await rm(archive, { force: true });
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("/usr/bin/zip", ["-q", "-r", archive, "."], { cwd: stage, stdio: ["ignore", "ignore", "pipe"] });
    let errorOutput = "";
    child.stderr.setEncoding("utf8"); child.stderr.on("data", (part: string) => { errorOutput = (errorOutput + part).slice(-2000); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Repaired archive creation timed out.")); }, 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); if (code === 0) resolvePromise(); else reject(new Error(`Repaired archive creation failed${errorOutput ? `: ${errorOutput}` : "."}`)); });
  });
  return archive;
}
