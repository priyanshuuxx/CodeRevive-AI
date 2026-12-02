import { mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export async function saveProject(root: string, projectId: string, project: unknown) {
  const destination = join(root, projectId, "project.json");
  await mkdir(join(root, projectId), { recursive: true });
  await writeFile(destination, JSON.stringify(project, null, 2), "utf8");
}
export async function loadProject(root: string, projectId: string) {
  return JSON.parse(await readFile(join(root, projectId, "project.json"), "utf8")) as unknown;
}

export async function listStoredProjects(root: string, ownerId: string) {
  let directories: string[];
  try { directories = await readdir(root); } catch { return []; }
  const projects = await Promise.all(directories.map(async (id) => {
    try {
      const project = JSON.parse(await readFile(join(root, id, "project.json"), "utf8")) as { projectId: string; ownerId?: string; source: string; status: string; importedAt: string; manifest: { projectName: string } };
      return project.ownerId === ownerId ? { id: project.projectId, name: project.manifest.projectName, source: project.source, status: project.status, created_at: project.importedAt } : undefined;
    } catch { return undefined; }
  }));
  return projects.filter((project): project is NonNullable<typeof project> => Boolean(project)).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function removeStoredProject(root: string, projectId: string) {
  await rm(join(root, projectId), { recursive: true, force: true });
}

export async function removeStoredProjectsForOwner(root: string, ownerId: string) {
  const projects = await listStoredProjects(root, ownerId);
  await Promise.all(projects.map((project) => removeStoredProject(root, project.id)));
  return projects.length;
}
