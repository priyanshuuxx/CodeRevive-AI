import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../../src/generated/prisma/client.js";
import type { AuthPersistence, ResetToken, StoredUser } from "./auth.js";

export type PersistedProject = { projectId: string; ownerId: string; source: string; status: string; name: string; manifest: unknown };

/** PostgreSQL JSON rejects U+0000 even though JavaScript strings permit it. */
export function sanitizeJsonForPostgres(value: unknown): Prisma.InputJsonValue {
  const serialized = JSON.stringify(value, (_key, current: unknown) => {
    if (typeof current === "string") return current.replaceAll("\u0000", "�");
    return current;
  });
  return JSON.parse(serialized ?? "null") as Prisma.InputJsonValue;
}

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
      await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS coderevive_users (id UUID PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL)`;
      await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS coderevive_password_resets (token_hash TEXT PRIMARY KEY, user_id UUID NOT NULL REFERENCES coderevive_users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL)`;
      await prisma.$executeRaw`CREATE INDEX IF NOT EXISTS coderevive_password_resets_user_idx ON coderevive_password_resets(user_id)`;
      await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS coderevive_revoked_users (user_id UUID PRIMARY KEY, revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
      await prisma.$executeRaw`CREATE TABLE IF NOT EXISTS coderevive_revoked_tokens (token_hash TEXT PRIMARY KEY, revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
    },
    async check() { try { await prisma.$queryRaw`SELECT 1`; return true; } catch { return false; } },
    async saveProject(project: PersistedProject) {
      const values = {
        ownerId: project.ownerId,
        name: project.name,
        source: project.source,
        status: project.status,
        manifest: sanitizeJsonForPostgres(project.manifest),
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
    authPersistence: {
      async findUserByEmail(email: string) {
        const rows = await prisma.$queryRaw<StoredUser[]>`SELECT id::text, email, password_hash AS "passwordHash", created_at::text AS "createdAt" FROM coderevive_users WHERE email = ${email} LIMIT 1`;
        return rows[0];
      },
      async findUserById(id: string) {
        const rows = await prisma.$queryRaw<StoredUser[]>`SELECT id::text, email, password_hash AS "passwordHash", created_at::text AS "createdAt" FROM coderevive_users WHERE id = ${id}::uuid LIMIT 1`;
        return rows[0];
      },
      async createUser(user: StoredUser) {
        await prisma.$executeRaw`INSERT INTO coderevive_users (id, email, password_hash, created_at) VALUES (${user.id}::uuid, ${user.email}, ${user.passwordHash}, ${user.createdAt}::timestamptz)`;
      },
      async updateUser(user: StoredUser) {
        await prisma.$executeRaw`UPDATE coderevive_users SET email = ${user.email}, password_hash = ${user.passwordHash} WHERE id = ${user.id}::uuid`;
      },
      async deleteUser(id: string) { await prisma.$executeRaw`DELETE FROM coderevive_users WHERE id = ${id}::uuid`; },
      async saveResetToken(token: ResetToken) {
        await prisma.$executeRaw`DELETE FROM coderevive_password_resets WHERE user_id = ${token.userId}::uuid OR expires_at <= NOW()`;
        await prisma.$executeRaw`INSERT INTO coderevive_password_resets (token_hash, user_id, expires_at) VALUES (${token.tokenHash}, ${token.userId}::uuid, ${token.expiresAt}::timestamptz)`;
      },
      async consumeResetToken(tokenHash: string) {
        const rows = await prisma.$queryRaw<ResetToken[]>`DELETE FROM coderevive_password_resets WHERE token_hash = ${tokenHash} RETURNING token_hash AS "tokenHash", user_id::text AS "userId", expires_at::text AS "expiresAt"`;
        return rows[0];
      },
      async revokeUser(id: string) { await prisma.$executeRaw`INSERT INTO coderevive_revoked_users (user_id) VALUES (${id}::uuid) ON CONFLICT (user_id) DO NOTHING`; },
      async revokeToken(tokenHash: string) { await prisma.$executeRaw`INSERT INTO coderevive_revoked_tokens (token_hash) VALUES (${tokenHash}) ON CONFLICT (token_hash) DO NOTHING`; },
      async isUserRevoked(id: string) { return Boolean((await prisma.$queryRaw<{ exists: boolean }[]>`SELECT EXISTS(SELECT 1 FROM coderevive_revoked_users WHERE user_id = ${id}::uuid) AS exists`)[0]?.exists); },
      async isTokenRevoked(tokenHash: string) { return Boolean((await prisma.$queryRaw<{ exists: boolean }[]>`SELECT EXISTS(SELECT 1 FROM coderevive_revoked_tokens WHERE token_hash = ${tokenHash}) AS exists`)[0]?.exists); },
    } satisfies AuthPersistence,
    async close() { await prisma.$disconnect(); },
  };
}
