import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { inspectConfiguration } from "./doctor.js";
import { redactSensitiveText } from "./retrieval.js";

const ignored = new Set(["node_modules", ".git", "dist", "build", "coverage", ".cache", ".next", "vendor", "__MACOSX", ".venv", "venv", "generated"]);
const sourceExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".html", ".yml", ".yaml", ".prisma"]);
const diagnosticExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".prisma"]);
type Finding = { id: string; severity: "low" | "medium"; rule: string; file: string; line: number; description: string; evidence: string; suggestion: string; confidence: "high" | "medium" };

async function walk(root: string, current = root, output: string[] = []): Promise<string[]> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (ignored.has(entry.name) || entry.name === ".DS_Store" || entry.name.startsWith("._")) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) await walk(root, full, output);
    else if (entry.isFile() && (sourceExtensions.has(`.${entry.name.split(".").pop()}`) || /^\.env\.(?:example|sample|template)$/.test(entry.name))) output.push(full);
  }
  return output;
}
function lineOf(content: string, index: number) { return content.slice(0, index).split("\n").length; }

export async function analyzeProject(root: string, extractedFileCount: number) {
  const files = await walk(root);
  const languages = new Set<string>();
  const frameworks = new Set<string>();
  const environmentVariables = new Set<string>();
  const endpoints: { method: string; path: string; file: string; line: number }[] = [];
  const findings: Finding[] = [];
  let linesOfCode = 0;
  let compilerDiagnostics: { status: "completed" | "skipped"; checkedFiles: number; errors: number; skippedReason?: string } = { status: "skipped", checkedFiles: 0, errors: 0, skippedReason: "No supported TypeScript files were found." };
  let testFiles = 0;
  let packageName = "Imported project";
  let scripts: Record<string, string> = {};
  let dependencies: string[] = [];
  const databaseModels = new Set<string>();
  const architectureNodes: { id: string; type: string; label: string; file: string }[] = [];
  const architectureEdges: { from: string; to: string; type: string }[] = [];
  const filesByRelativePath = new Set(files.map((file) => relative(root, file).replaceAll("\\", "/")));
  for (const file of files) {
    const rel = relative(root, file);
    if (!/^\.env(?:\.|$)/.test(rel)) architectureNodes.push({ id: `file:${rel}`, type: rel.endsWith("package.json") ? "manifest" : "file", label: rel.split("/").at(-1) ?? rel, file: rel });
    const extension = `.${file.split(".").pop()}`;
    if ([".ts", ".tsx"].includes(extension)) languages.add("TypeScript");
    if ([".js", ".jsx", ".mjs", ".cjs"].includes(extension)) languages.add("JavaScript");
    if (file.includes(".test.") || file.includes(".spec.") || file.includes("__tests__")) testFiles++;
    const info = await stat(file);
    if (info.size > 2 * 1024 * 1024) continue;
    const content = await readFile(file, "utf8");
    if (content.includes("\u0000")) continue;
    linesOfCode += content.split("\n").filter((line) => line.trim() && !line.trim().startsWith("//")).length;
    if (/\.[cm]?[jt]sx?$/i.test(rel)) {
      const scriptKind = /\.tsx$/i.test(rel) ? ts.ScriptKind.TSX : /\.jsx$/i.test(rel) ? ts.ScriptKind.JSX : /\.tsx?$/i.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
      const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, scriptKind);
      for (const diagnostic of (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics) {
        const start = diagnostic.start ?? 0;
        const line = source.getLineAndCharacterOfPosition(start).line;
        const snippet = content.split("\n")[line] ?? "";
        findings.push({
          id: `syntax-${findings.length + 1}`,
          severity: "medium",
          rule: "typescript-parser-diagnostic",
          file: rel,
          line: line + 1,
          description: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
          evidence: redactSensitiveText(snippet.trim().slice(0, 240)),
          suggestion: "Correct the parser diagnostic, then run the project's build and test commands in an approved isolated worker.",
          confidence: "high",
        });
      }
    }
    if (rel === "package.json") {
      try {
        const pkg = JSON.parse(content) as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        packageName = pkg.name || packageName; scripts = pkg.scripts || {}; dependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
        if (dependencies.includes("react")) frameworks.add("React"); if (dependencies.includes("vite")) frameworks.add("Vite"); if (dependencies.includes("express")) frameworks.add("Express"); if (dependencies.includes("prisma")) frameworks.add("Prisma");
        if (dependencies.includes("mongoose")) { frameworks.add("Mongoose"); frameworks.add("MongoDB"); }
        if (dependencies.includes("pg") || dependencies.includes("postgres")) frameworks.add("PostgreSQL");
      } catch { /* malformed JSON is surfaced as a finding by project tooling later */ }
    }
    if (/\.prisma$/i.test(rel)) for (const match of content.matchAll(/^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) databaseModels.add(match[1]);
    if (/\.[cm]?[jt]sx?$/i.test(rel)) for (const match of content.matchAll(/\bmongoose\.model\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g)) databaseModels.add(match[1]);
    if (diagnosticExtensions.has(extension)) for (const match of content.matchAll(/(?:from\s*|import\s*(?:\(\s*)?|require\s*\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = join(dirname(rel), match[1]).replaceAll("\\", "/");
      const normalized = base.split("/").reduce<string[]>((parts, item) => { if (!item || item === ".") return parts; if (item === "..") parts.pop(); else parts.push(item); return parts; }, []).join("/");
      const candidates = [normalized, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"].map((extension) => normalized + extension), ...["index.ts", "index.tsx", "index.js", "index.jsx"].map((entry) => `${normalized}/${entry}`)];
      const target = candidates.find((candidate) => filesByRelativePath.has(candidate));
      if (target) architectureEdges.push({ from: `file:${rel}`, to: `file:${target}`, type: "imports" });
      else findings.push({ id: `broken-import-${findings.length + 1}`, severity: "medium", rule: "unresolved-relative-import", file: rel, line: lineOf(content, match.index ?? 0), description: "Relative import does not resolve to a project file with a supported source extension.", evidence: match[1], suggestion: "Check the import path, file name casing, and whether the target file is included in the project.", confidence: "high" });
    }
    for (const match of content.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)|import\.meta\.env\.([A-Z][A-Z0-9_]*)/g)) environmentVariables.add(match[1] || match[2]);
    for (const match of content.matchAll(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/g)) endpoints.push({ method: match[1].toUpperCase(), path: match[2], file: rel, line: lineOf(content, match.index ?? 0) });
    if (diagnosticExtensions.has(extension)) for (const match of content.matchAll(/\b(TODO|FIXME)\b[:\s-]*(.*)/g)) {
      const line = content.split("\n")[lineOf(content, match.index ?? 0) - 1] ?? "";
      // Ignore the detector's own regex literals; a finding needs a source comment or text marker.
      if (line.includes("matchAll(/") || !/(?:\/\/|\/\*|#|<!--)\s*(?:TODO|FIXME)\b/.test(line)) continue;
      findings.push({ id: `todo-${findings.length + 1}`, severity: "low", rule: "maintenance-marker", file: rel, line: lineOf(content, match.index ?? 0), description: `${match[1]} marker requires review.`, evidence: match[0].trim().slice(0, 240), suggestion: "Resolve the item or replace it with a tracked issue reference.", confidence: "high" });
    }
    if (diagnosticExtensions.has(extension)) for (const match of content.matchAll(/(?:function\s+\w+\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{\s*\}/g)) findings.push({ id: `empty-${findings.length + 1}`, severity: "medium", rule: "suspicious-empty-function", file: rel, line: lineOf(content, match.index ?? 0), description: "Empty function body may represent incomplete behavior.", evidence: match[0].slice(0, 240), suggestion: "Implement the intended behavior or document why this callback is intentionally empty.", confidence: "high" });
    if (diagnosticExtensions.has(extension)) for (const match of content.matchAll(/(?:API[_-]?KEY|SECRET|PASSWORD|TOKEN)\s*[:=]\s*["']([^"'\s]{12,})["']/gi)) {
      const candidate = match[1];
      if (/^(?:process\.env|import\.meta\.env)/.test(candidate)) continue;
      findings.push({ id: `secret-${findings.length + 1}`, severity: "medium", rule: "possible-hardcoded-secret", file: rel, line: lineOf(content, match.index ?? 0), description: "Potential hardcoded credential requires review.", evidence: `${match[0].slice(0, Math.min(match[0].length - candidate.length, 80))}[REDACTED]`, suggestion: "Move the value to a secret manager or environment variable, rotate it if it is active, and remove it from version control.", confidence: "high" });
    }
    const securityPatterns = [
      { rule: "dynamic-code-evaluation", pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/g, description: "Dynamic string evaluation can execute input as code.", suggestion: "Avoid evaluating strings as code; use an explicit parser or constrained dispatch." },
      { rule: "dom-html-injection-sink", pattern: /(?:\.innerHTML\s*=|dangerouslySetInnerHTML\s*=)/g, description: "HTML injection sink requires review of the value's trust and escaping.", suggestion: "Prefer text APIs or sanitize untrusted HTML with a maintained sanitizer." },
      { rule: "shell-command-execution", pattern: /\b(?:exec|execSync)\s*\(/g, description: "Shell command execution requires review of how command input is validated.", suggestion: "Prefer argument-array process APIs and strict allowlists; never concatenate untrusted input into a command." },
    ];
    if (diagnosticExtensions.has(extension)) for (const item of securityPatterns) for (const match of content.matchAll(item.pattern)) {
      const line = lineOf(content, match.index ?? 0);
      const evidence = content.split("\n")[line - 1] ?? match[0];
      findings.push({ id: `${item.rule}-${findings.length + 1}`, severity: "medium", rule: item.rule, file: rel, line, description: item.description, evidence: redactSensitiveText(evidence.trim().slice(0, 240)), suggestion: item.suggestion, confidence: "medium" });
    }
  }
  const typeScriptFiles = files.filter((file) => /\.tsx?$/i.test(file));
  const typeScriptBytes = (await Promise.all(typeScriptFiles.map(async (file) => (await stat(file)).size))).reduce((sum, size) => sum + size, 0);
  if (typeScriptFiles.length && typeScriptFiles.length <= 200 && typeScriptBytes <= 10 * 1024 * 1024) {
    try {
      const program = ts.createProgram({
        rootNames: typeScriptFiles,
        options: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          jsx: ts.JsxEmit.ReactJSX,
          strict: true,
          noEmit: true,
          noResolve: true,
          skipLibCheck: true,
          types: [],
        },
      });
      const parseLocations = new Set(findings.filter((finding) => finding.rule === "typescript-parser-diagnostic").map((finding) => `${finding.file}:${finding.line}`));
      let errors = 0;
      for (const diagnostic of ts.getPreEmitDiagnostics(program).slice(0, 250)) {
        if (diagnostic.category !== ts.DiagnosticCategory.Error || !diagnostic.file || diagnostic.start === undefined) continue;
        // Missing external packages/types depend on installation state; the platform never installs project dependencies here.
        if ([2307, 2688, 6053].includes(diagnostic.code)) continue;
        const file = relative(root, diagnostic.file.fileName).replaceAll("\\", "/");
        if (!file || file.startsWith("../") || file === "..") continue;
        const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
        if (parseLocations.has(`${file}:${line + 1}`)) continue;
        const evidence = diagnostic.file.text.split("\n")[line] ?? "";
        findings.push({
          id: `typecheck-${findings.length + 1}`,
          severity: "medium",
          rule: "typescript-type-diagnostic",
          file,
          line: line + 1,
          description: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
          evidence: redactSensitiveText(evidence.trim().slice(0, 240)),
          suggestion: "Review this compiler diagnostic against the project's own tsconfig; dependencies and project scripts were not installed or executed.",
          confidence: "medium",
        });
        errors++;
      }
      compilerDiagnostics = { status: "completed", checkedFiles: typeScriptFiles.length, errors };
    } catch {
      compilerDiagnostics = { status: "skipped", checkedFiles: 0, errors: 0, skippedReason: "Static compiler analysis could not initialize for this project." };
    }
  } else if (typeScriptFiles.length) {
    compilerDiagnostics = { status: "skipped", checkedFiles: 0, errors: 0, skippedReason: "The project exceeds the bounded TypeScript compiler limit of 200 files or 10 MiB." };
  }
  const doctor = await inspectConfiguration(root, { environmentVariables: [...environmentVariables], scripts, dependencies, files: [...filesByRelativePath] });
  const packageManagers = [
    filesByRelativePath.has("package-lock.json") ? "npm" : undefined,
    filesByRelativePath.has("pnpm-lock.yaml") ? "pnpm" : undefined,
    filesByRelativePath.has("yarn.lock") ? "Yarn" : undefined,
    filesByRelativePath.has("bun.lock") || filesByRelativePath.has("bun.lockb") ? "Bun" : undefined,
  ].filter((value): value is string => Boolean(value));
  const entryPoints = ["index.html", "src/main.tsx", "src/main.jsx", "src/index.tsx", "src/index.jsx", "src/main.ts", "src/main.js", "src/index.ts", "src/index.js", "server/index.ts", "server/index.js", "src/server.ts", "src/server.js", "index.ts", "index.js"].filter((file) => filesByRelativePath.has(file));
  const adjacency = new Map<string, string[]>();
  for (const edge of architectureEdges) adjacency.set(edge.from, [...(adjacency.get(edge.from) ?? []), edge.to]);
  const cycles: string[][] = [];
  const seenCycles = new Set<string>();
  const findPath = (from: string, target: string, seen = new Set<string>()): string[] | undefined => {
    if (from === target) return [from];
    if (seen.has(from)) return undefined;
    seen.add(from);
    for (const next of adjacency.get(from) ?? []) {
      const path = findPath(next, target, seen);
      if (path) return [from, ...path];
    }
    return undefined;
  };
  for (const edge of architectureEdges) {
    const path = findPath(edge.to, edge.from);
    if (!path) continue;
    const cycle = [edge.from, ...path];
    const key = [...new Set(cycle.slice(0, -1))].sort().join("|");
    if (seenCycles.has(key)) continue;
    seenCycles.add(key);
    cycles.push(cycle.map((item) => item.replace(/^file:/, "")));
  }
  const uniqueFindings = findings.filter((finding, index, all) => all.findIndex((item) => item.rule === finding.rule && item.file === finding.file && item.line === finding.line) === index);
  const medium = uniqueFindings.filter((finding) => finding.severity === "medium").length;
  const low = uniqueFindings.filter((finding) => finding.severity === "low").length;
  const healthScore = Math.max(0, 100 - medium * 8 - low * 2 - doctor.summary.warning * 2);
  const summary = { healthScore, basis: "100 minus 8 points per medium static finding, 2 per low finding, and 2 per configuration warning. Runtime checks are not included until executed.", counts: { critical: 0, high: 0, medium, low, passed: doctor.summary.pass, warnings: doctor.summary.warning, skipped: 1, unverified: uniqueFindings.filter((finding) => finding.confidence !== "high").length }, topPriorities: uniqueFindings.filter((finding) => finding.severity === "medium").slice(0, 5).map((finding) => ({ id: finding.id, description: finding.description, file: finding.file, line: finding.line })), deploymentReadiness: { status: "insufficient_evidence", detail: "Build, browser, dependency and runtime checks must be recorded in the isolated worker before deployment readiness can be assessed." } };
  return { projectName: packageName, fileCount: extractedFileCount, analyzedSourceFiles: files.length, linesOfCode, languages: [...languages], frameworks: [...frameworks], packageManagers, entryPoints, databaseModels: [...databaseModels], dependencies, scripts, testFiles, endpoints, environmentVariables: [...environmentVariables], findings: uniqueFindings, compilerDiagnostics, architecture: { nodes: architectureNodes, edges: architectureEdges, cycles }, doctor, summary, execution: { mode: "static_only", reason: "Dynamic execution is disabled until a hardened isolated worker is configured." } };
}
