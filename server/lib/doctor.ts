import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

export type DoctorCheck = { id: string; status: "pass" | "warning" | "blocked"; title: string; detail: string; evidence?: string };

/** Checks project configuration without executing untrusted project code. */
export async function inspectConfiguration(root: string, input: { environmentVariables: string[]; scripts: Record<string, string>; dependencies: string[]; files: string[] }) {
  const checks: DoctorCheck[] = [];
  const has = (name: string) => input.files.some((file) => file === name || file.endsWith(`/${name}`));
  const packageFile = input.files.find((file) => file === "package.json" || file.endsWith("/package.json"));
  checks.push({ id: "package-json", status: packageFile ? "pass" : "warning", title: "Node project manifest", detail: packageFile ? `Found ${packageFile}.` : "No package.json was found; npm build and test checks are unavailable." });
  const locks = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"].filter(has);
  checks.push({ id: "lockfile", status: locks.length > 1 ? "warning" : locks.length === 1 ? "pass" : "warning", title: "Dependency lockfile", detail: locks.length ? `Detected ${locks.join(", ")}.` : "No supported JavaScript dependency lockfile was found." });
  const testScript = input.scripts.test;
  checks.push({ id: "test-script", status: testScript && !/\bno test specified\b/i.test(testScript) ? "pass" : "warning", title: "Test command", detail: testScript ? `package.json defines: ${testScript}` : "No npm test script is defined." });
  const buildScript = input.scripts.build;
  checks.push({ id: "build-script", status: buildScript ? "pass" : "warning", title: "Build command", detail: buildScript ? `package.json defines: ${buildScript}` : "No npm build script is defined." });
  const nodeEngine = await readJson(packageFile ? join(root, packageFile) : "");
  const engine = nodeEngine?.engines?.node;
  checks.push({ id: "node-engine", status: engine ? "pass" : "warning", title: "Node.js version requirement", detail: engine ? `Declared engine: ${engine}. Compare it with the selected worker runtime before execution.` : "No Node.js engine range is declared." });
  const examples = [".env.example", ".env.sample", ".env.template"].filter(has);
  let exampleKeys = new Set<string>();
  for (const example of examples) {
    try { const body = await readFile(join(root, example), "utf8"); for (const line of body.split(/\r?\n/)) { const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line); if (match) exampleKeys.add(match[1]); } } catch { /* report only metadata */ }
  }
  const undocumented = input.environmentVariables.filter((name) => !exampleKeys.has(name));
  checks.push({ id: "environment-template", status: input.environmentVariables.length === 0 || examples.length ? "pass" : "warning", title: "Environment variable template", detail: examples.length ? `Found ${examples.join(", ")}; ${undocumented.length} referenced variable(s) are not documented there.` : input.environmentVariables.length ? "Source references environment variables but no .env.example, .env.sample, or .env.template was found." : "No environment variable references were detected." , ...(undocumented.length ? { evidence: undocumented.join(", ") } : {}) });
  const typescript = input.dependencies.includes("typescript") || has("tsconfig.json");
  if (typescript) checks.push({ id: "typescript-config", status: has("tsconfig.json") ? "pass" : "warning", title: "TypeScript configuration", detail: has("tsconfig.json") ? "Found tsconfig.json." : "TypeScript is referenced but tsconfig.json is missing." });
  const apiBaseUrls = await findApiUrls(root, input.files);
  const localhostUrls = apiBaseUrls.filter((url) => /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(url));
  if (apiBaseUrls.length) checks.push({ id: "api-base-url", status: localhostUrls.length ? "warning" : "pass", title: "Frontend API base URL", detail: localhostUrls.length ? "A localhost API URL is hard-coded; verify it matches the target runtime and CORS configuration." : "No localhost API URL was found in common frontend environment files.", ...(localhostUrls.length ? { evidence: [...new Set(localhostUrls)].join(", ") } : {}) });
  const configs = ["vite.config.ts", "vite.config.js", "tsconfig.json", "Dockerfile", "docker-compose.yml", "compose.yml"].filter(has);
  checks.push({ id: "configuration-files", status: configs.length ? "pass" : "warning", title: "Build and deployment configuration", detail: configs.length ? `Found ${configs.join(", ")}.` : "No common TypeScript, Vite, or Docker configuration files were found." });
  return { checks, summary: { pass: checks.filter((item) => item.status === "pass").length, warning: checks.filter((item) => item.status === "warning").length, blocked: checks.filter((item) => item.status === "blocked").length }, executionPerformed: false };
}

async function readJson(path: string) {
  if (!path) return undefined;
  try { return JSON.parse(await readFile(path, "utf8")) as { engines?: { node?: string } }; } catch { return undefined; }
}

async function findApiUrls(root: string, files: string[]) {
  const urls: string[] = [];
  for (const file of files.filter((item) => /(^|\/)(?:\.env(?:\.[^/]*)?|vite\.config\.[^/]+)$/.test(item))) {
    try { const text = await readFile(join(root, file), "utf8"); for (const match of text.matchAll(/(?:VITE_[A-Z0-9_]*(?:API|BASE|URL)[A-Z0-9_]*|baseURL)\s*[=:]\s*["']?(https?:\/\/[^\s"']+)/gi)) urls.push(match[1]); } catch { /* report only available evidence */ }
  }
  return urls;
}
