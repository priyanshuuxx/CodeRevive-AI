const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const branchPart = /^[A-Za-z0-9._/-]+$/;

export function parsePublicGitHubUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Enter a valid GitHub repository URL."); }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS URL from github.com without query parameters.");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+(?:\.git)?$/.test(parts[1])) {
    throw new Error("Use a repository URL in the form https://github.com/owner/repository.");
  }
  return { owner: parts[0], repo: parts[1].replace(/\.git$/i, "") };
}

export function validateRepositoryBranch(branch: string) {
  if (!branch || branch.length > 255 || !branchPart.test(branch) || branch.startsWith("/") || branch.endsWith("/") || branch.includes("..") || branch.includes("//")) {
    throw new Error("Enter a valid branch name (up to 255 characters).");
  }
  return branch;
}

async function readBounded(response: Response) {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_ARCHIVE_BYTES) throw new Error("Public repository archive exceeds the 100 MB import limit.");
  if (!response.body) throw new Error("GitHub returned an empty repository archive.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ARCHIVE_BYTES) {
        await reader.cancel();
        throw new Error("Public repository archive exceeds the 100 MB import limit.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}

export async function downloadPublicGitHubArchive(repositoryUrl: string, branchName: string) {
  const { owner, repo } = parsePublicGitHubUrl(repositoryUrl);
  const branch = validateRepositoryBranch(branchName);
  const timeout = AbortSignal.timeout(20_000);
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(branch)}`;
  const commitResponse = await fetch(apiUrl, { headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "CodeRevive-AI" }, signal: timeout, redirect: "error" });
  if (!commitResponse.ok) throw new Error(commitResponse.status === 404 ? "GitHub repository or branch was not found, or the repository is private." : `GitHub could not resolve this branch (HTTP ${commitResponse.status}).`);
  const commitPayload = await commitResponse.json() as { sha?: unknown };
  if (typeof commitPayload.sha !== "string" || !/^[a-f0-9]{40}$/i.test(commitPayload.sha)) throw new Error("GitHub did not return a valid commit identifier.");
  const archiveUrl = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${commitPayload.sha}`;
  const archiveResponse = await fetch(archiveUrl, { headers: { "User-Agent": "CodeRevive-AI" }, signal: timeout, redirect: "error" });
  if (!archiveResponse.ok) throw new Error(`GitHub archive download failed (HTTP ${archiveResponse.status}).`);
  const archive = await readBounded(archiveResponse);
  if (archive.byteLength < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) throw new Error("GitHub returned an invalid ZIP archive.");
  return { owner, repo, branch, commit: commitPayload.sha, archive };
}
