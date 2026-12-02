import { lstat, readFile, readdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

const ignoredDirectories = new Set([".git", "node_modules", "dist", "build", "coverage", ".cache", ".next"]);
const allowedEnvironmentFiles = new Set([".env.example", ".env.sample", ".env.template"]);
const privateFile = (name: string) => (name === ".env" || name.startsWith(".env.")) && !allowedEnvironmentFiles.has(name) || /\.(?:pem|key|p12|pfx)$/i.test(name);

export async function listProjectFiles(workspace: string, limit = 2_000) {
  const files: { path: string; size: number }[] = [];
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (files.length >= limit || entry.isSymbolicLink() || privateFile(entry.name)) continue;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) { if (!ignoredDirectories.has(entry.name)) await walk(absolute); continue; }
      if (!entry.isFile()) continue;
      const info = await lstat(absolute);
      files.push({ path: relative(workspace, absolute).split(sep).join("/"), size: info.size });
    }
  }
  await walk(workspace);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

export async function readProjectFile(workspace: string, requestedPath: string) {
  if (!requestedPath || requestedPath.includes("\0")) throw new Error("A project file path is required.");
  const absolute = resolve(workspace, requestedPath);
  const projectRelative = relative(workspace, absolute);
  if (!projectRelative || projectRelative === ".." || projectRelative.startsWith(`..${sep}`) || projectRelative.startsWith(sep)) throw new Error("The requested file is outside the project workspace.");
  const segments = projectRelative.split(sep);
  if (segments.some((segment) => ignoredDirectories.has(segment) || privateFile(segment))) throw new Error("This file is excluded from the project explorer.");
  const info = await lstat(absolute);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("The requested path is not a readable project file.");
  if (info.size > 250_000) throw new Error("Files larger than 250 KB are not displayed.");
  const content = await readFile(absolute, "utf8");
  if (content.includes("\0")) throw new Error("Binary files are not displayed.");
  return { path: projectRelative.split(sep).join("/"), size: info.size, content };
}
