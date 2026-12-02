import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Connection = { ownerId: string; githubLogin: string; token: string; createdAt: string };
const api = "https://api.github.com";
function key() { return createHash("sha256").update(process.env.TOKEN_ENCRYPTION_KEY ?? process.env.JWT_SECRET ?? "development-only-change-this-secret").digest(); }
function encrypt(value: string) { const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key(), iv); const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]); return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${encrypted.toString("base64url")}`; }
function decrypt(value: string) { const [iv, tag, payload] = value.split("."); const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url")); decipher.setAuthTag(Buffer.from(tag, "base64url")); return Buffer.concat([decipher.update(Buffer.from(payload, "base64url")), decipher.final()]).toString("utf8"); }

export function githubConfigured() { return Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET && process.env.GITHUB_CALLBACK_URL); }
export function createGitHubStore(root: string) {
  const file = join(root, "github-connections.json");
  const read = async (): Promise<Connection[]> => { try { return JSON.parse(await readFile(file, "utf8")) as Connection[]; } catch { return []; } };
  const write = async (connections: Connection[]) => { await mkdir(root, { recursive: true }); await writeFile(file, JSON.stringify(connections, null, 2), "utf8"); };
  return {
    async disconnect(ownerId: string) { await write((await read()).filter((connection) => connection.ownerId !== ownerId)); },
    async exchangeCode(code: string, ownerId: string) {
      if (!githubConfigured()) throw new Error("GitHub OAuth is not configured.");
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ client_id: process.env.GITHUB_CLIENT_ID, client_secret: process.env.GITHUB_CLIENT_SECRET, code, redirect_uri: process.env.GITHUB_CALLBACK_URL }) });
      const tokenPayload = await tokenResponse.json() as { access_token?: string; error?: string; error_description?: string };
      if (!tokenResponse.ok || !tokenPayload.access_token) throw new Error(tokenPayload.error_description ?? tokenPayload.error ?? "GitHub token exchange failed.");
      const profileResponse = await fetch(`${api}/user`, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${tokenPayload.access_token}`, "X-GitHub-Api-Version": "2022-11-28" } });
      const profile = await profileResponse.json() as { login?: string };
      if (!profileResponse.ok || !profile.login) throw new Error("GitHub profile lookup failed.");
      const connections = (await read()).filter((connection) => connection.ownerId !== ownerId);
      await write([...connections, { ownerId, githubLogin: profile.login, token: encrypt(tokenPayload.access_token), createdAt: new Date().toISOString() }]);
      return { login: profile.login };
    },
    async status(ownerId: string) { const connection = (await read()).find((candidate) => candidate.ownerId === ownerId); return connection ? { connected: true, login: connection.githubLogin, connectedAt: connection.createdAt } : { connected: false }; },
    async repositories(ownerId: string) {
      const connection = (await read()).find((candidate) => candidate.ownerId === ownerId); if (!connection) throw new Error("Connect GitHub before listing repositories.");
      const response = await fetch(`${api}/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100`, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${decrypt(connection.token)}`, "X-GitHub-Api-Version": "2022-11-28" } });
      if (!response.ok) throw new Error("GitHub repository lookup failed.");
      const repositories = await response.json() as { id: number; full_name: string; private: boolean; default_branch: string; html_url: string; updated_at: string }[];
      return repositories.map(({ id, full_name, private: isPrivate, default_branch, html_url, updated_at }) => ({ id, fullName: full_name, private: isPrivate, defaultBranch: default_branch, url: html_url, updatedAt: updated_at }));
    },
    async branches(ownerId: string, fullName: string) {
      const connection = (await read()).find((candidate) => candidate.ownerId === ownerId); if (!connection) throw new Error("Connect GitHub before listing branches.");
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) throw new Error("Invalid repository name.");
      const response = await fetch(`${api}/repos/${fullName}/branches?per_page=100`, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${decrypt(connection.token)}`, "X-GitHub-Api-Version": "2022-11-28" } });
      if (!response.ok) throw new Error("GitHub branch lookup failed.");
      const branches = await response.json() as { name: string; commit: { sha: string } }[];
      return branches.map((branch) => ({ name: branch.name, commit: branch.commit.sha }));
    },
    async archive(ownerId: string, fullName: string, branch: string) {
      const connection = (await read()).find((candidate) => candidate.ownerId === ownerId); if (!connection) throw new Error("Connect GitHub before importing repositories.");
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || !branch || branch.length > 255) throw new Error("Invalid repository or branch.");
      const response = await fetch(`${api}/repos/${fullName}/zipball/${encodeURIComponent(branch)}`, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${decrypt(connection.token)}`, "X-GitHub-Api-Version": "2022-11-28" } });
      if (!response.ok) throw new Error("GitHub archive download failed.");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength > 500 * 1024 * 1024) throw new Error("Repository archive exceeds the 500 MB import limit.");
      return bytes;
    },
  };
}
