import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export type SessionUser = { id: string; email: string };
type StoredUser = SessionUser & { passwordHash: string; createdAt: string };
type ResetToken = { tokenHash: string; userId: string; expiresAt: string };
const secret = process.env.JWT_SECRET ?? "development-only-change-this-secret";
let revokedUsersFile = join(process.cwd(), ".runtime", "accounts", "revoked-users.json");
let revokedTokensFile = join(process.cwd(), ".runtime", "accounts", "revoked-tokens.json");
if (!process.env.JWT_SECRET && process.env.NODE_ENV === "production") throw new Error("JWT_SECRET is required in production.");

export function createUserStore(root: string) {
  const file = join(root, "users.json");
  const resetFile = join(root, "password-reset-tokens.json");
  revokedUsersFile = join(root, "revoked-users.json");
  revokedTokensFile = join(root, "revoked-tokens.json");
  const read = async (): Promise<StoredUser[]> => { try { return JSON.parse(await readFile(file, "utf8")) as StoredUser[]; } catch { return []; } };
  const write = async (users: StoredUser[]) => { await mkdir(root, { recursive: true }); await writeFile(file, JSON.stringify(users, null, 2), "utf8"); };
  const readTokens = async (): Promise<ResetToken[]> => { try { return JSON.parse(await readFile(resetFile, "utf8")) as ResetToken[]; } catch { return []; } };
  const writeTokens = async (tokens: ResetToken[]) => { await mkdir(root, { recursive: true }); await writeFile(resetFile, JSON.stringify(tokens, null, 2), "utf8"); };
  return {
    async register(email: string, password: string) {
      const users = await read();
      const normalized = email.trim().toLowerCase();
      if (users.some((user) => user.email === normalized)) throw new Error("An account already exists for this email.");
      const user: StoredUser = { id: randomUUID(), email: normalized, passwordHash: await bcrypt.hash(password, 12), createdAt: new Date().toISOString() };
      await write([...users, user]); return { id: user.id, email: user.email };
    },
    async login(email: string, password: string) {
      const user = (await read()).find((candidate) => candidate.email === email.trim().toLowerCase());
      if (!user || !(await bcrypt.compare(password, user.passwordHash))) throw new Error("Invalid email or password.");
      return { id: user.id, email: user.email };
    },
    async verifyPassword(userId: string, password: string) {
      const user = (await read()).find((candidate) => candidate.id === userId);
      return Boolean(user && await bcrypt.compare(password, user.passwordHash));
    },
    async updateProfile(userId: string, email: string, password: string) {
      const users = await read();
      const index = users.findIndex((candidate) => candidate.id === userId);
      if (index < 0 || !(await bcrypt.compare(password, users[index].passwordHash))) throw new Error("Password confirmation failed.");
      const normalized = email.trim().toLowerCase();
      if (users.some((candidate, itemIndex) => itemIndex !== index && candidate.email === normalized)) throw new Error("An account already exists for this email.");
      users[index] = { ...users[index], email: normalized };
      await write(users);
      return { id: users[index].id, email: users[index].email };
    },
    async createPasswordReset(email: string) {
      const user = (await read()).find((candidate) => candidate.email === email.trim().toLowerCase());
      if (!user) return undefined;
      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const tokens = (await readTokens()).filter((item) => item.userId !== user.id && new Date(item.expiresAt) > new Date());
      await writeTokens([...tokens, { tokenHash, userId: user.id, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }]);
      return { email: user.email, token };
    },
    async resetPassword(token: string, password: string) {
      const hash = createHash("sha256").update(token).digest("hex");
      const tokens = await readTokens(); const reset = tokens.find((item) => item.tokenHash === hash && new Date(item.expiresAt) > new Date());
      if (!reset) throw new Error("This password-reset link is invalid or has expired.");
      const users = await read(); const userIndex = users.findIndex((user) => user.id === reset.userId);
      if (userIndex < 0) throw new Error("This password-reset link is invalid.");
      users[userIndex] = { ...users[userIndex], passwordHash: await bcrypt.hash(password, 12) };
      await write(users); await writeTokens(tokens.filter((item) => item.tokenHash !== hash));
    },
    async deleteAccount(userId: string, password: string) {
      const users = await read();
      const user = users.find((candidate) => candidate.id === userId);
      if (!user || !(await bcrypt.compare(password, user.passwordHash))) throw new Error("Password confirmation failed.");
      await write(users.filter((candidate) => candidate.id !== userId));
      await writeTokens((await readTokens()).filter((item) => item.userId !== userId));
      const revoked = await readFile(revokedUsersFile, "utf8").then((value) => JSON.parse(value) as string[]).catch(() => []);
      await mkdir(root, { recursive: true });
      await writeFile(revokedUsersFile, JSON.stringify([...new Set([...revoked, userId])]), "utf8");
    },
  };
}
export function issueToken(user: SessionUser) { return jwt.sign({ sub: user.id, email: user.email, jti: randomUUID() }, secret, { expiresIn: "8h", issuer: "coderevive-ai" }); }
export function issueOAuthState(user: SessionUser) { return jwt.sign({ sub: user.id, email: user.email, purpose: "github-oauth" }, secret, { expiresIn: "10m", issuer: "coderevive-ai" }); }
export function verifyOAuthState(state: string): SessionUser {
  const payload = jwt.verify(state, secret, { issuer: "coderevive-ai" }) as jwt.JwtPayload;
  if (payload.purpose !== "github-oauth" || !payload.sub || !payload.email) throw new Error("Invalid OAuth state.");
  return { id: String(payload.sub), email: String(payload.email) };
}
export interface AuthenticatedRequest extends Request { user?: SessionUser }
export async function revokeSessionToken(token: string) {
  const hash = createHash("sha256").update(token).digest("hex");
  const hashes: string[] = await readFile(revokedTokensFile, "utf8").then((value) => JSON.parse(value) as string[]).catch((): string[] => []);
  await mkdir(join(revokedTokensFile, ".."), { recursive: true });
  await writeFile(revokedTokensFile, JSON.stringify([...new Set([...hashes, hash])]), "utf8");
}
export async function requireUser(request: AuthenticatedRequest, response: Response, next: NextFunction) {
  const token = request.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return response.status(401).json({ error: "Authentication is required." });
  try {
    const payload = jwt.verify(token, secret, { issuer: "coderevive-ai" }) as jwt.JwtPayload;
    const userId = String(payload.sub);
    const revoked: string[] = await readFile(revokedUsersFile, "utf8").then((value) => JSON.parse(value) as string[]).catch((): string[] => []);
    if (revoked.includes(userId)) return response.status(401).json({ error: "This account session has been revoked." });
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const revokedTokens: string[] = await readFile(revokedTokensFile, "utf8").then((value) => JSON.parse(value) as string[]).catch((): string[] => []);
    if (revokedTokens.includes(tokenHash)) return response.status(401).json({ error: "This session has been signed out." });
    request.user = { id: userId, email: String(payload.email) }; next();
  }
  catch { return response.status(401).json({ error: "Your session is invalid or expired." }); }
}
