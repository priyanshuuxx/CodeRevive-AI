import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../../src/generated/prisma/client.js";

export type PersistedProject = { projectId: string; ownerId: string; source: string; status: string; name: string; manifest: unknown };

/** Prisma is the source of truth for project metadata; project archives and workspaces stay on local/object storage. */
export function createDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return undefined;
  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });
  return {
    async initialize() {
      await prisma.$connect();
      await prisma.$queryRaw`SELECT 1`;
    },
    async check() { try { await prisma.$queryRaw`SELECT 1`; return true; } catch { return false; } },
    async saveProject(project: PersistedProject) {
      const values = {
        ownerId: project.ownerId,
        name: project.name,
        source: project.source,
        status: project.status,
        manifest: project.manifest as Prisma.InputJsonValue,
      };
      await prisma.project.upsert({ where: { id: project.projectId }, create: { id: project.projectId, ...values }, update: { ...values, updatedAt: new Date() } });
    },
    async listProjects(ownerId: string) {
      return prisma.project.findMany({ where: { ownerId }, select: { id: true, name: true, source: true, status: true, createdAt: true }, orderBy: { createdAt: "desc" } });
    },
    async ownsProject(projectId: string, ownerId: string) {
      return Boolean(await prisma.project.findFirst({ where: { id: projectId, ownerId }, select: { id: true } }));
    },
    async deleteProject(projectId: string, ownerId: string) {
      const result = await prisma.project.deleteMany({ where: { id: projectId, ownerId } });
      return result.count === 1;
    },
    async deleteProjects(ownerId: string) {
      await prisma.project.deleteMany({ where: { ownerId } });
    },
    async close() { await prisma.$disconnect(); },
  };
}
