import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";

const ignored = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", "vendor", ".runtime", "generated"]);
const allowed = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".html", ".css", ".md", ".yml", ".yaml", ".prisma"]);
const secretLine = /((?:api[_-]?key|secret|password|token|private[_-]?key)\s*[:=]\s*)(["']?)[^\s"'`,;]+/gi;

async function collect(root: string, current = root, output: string[] = []): Promise<string[]> {
  for (const item of await readdir(current, { withFileTypes: true })) {
    if (ignored.has(item.name) || /^\.env(?:$|\.)/.test(item.name)) continue;
    const full = join(current, item.name);
    if (item.isDirectory()) await collect(root, full, output);
    else if (item.isFile() && allowed.has(extname(item.name).toLowerCase())) output.push(full);
  }
  return output;
}

export function redactSensitiveText(text: string) {
  return text.replace(/-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|$)/gi, "[REDACTED PRIVATE KEY MATERIAL]").split(/\r?\n/).map((line) => /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/i.test(line) ? "[REDACTED PRIVATE KEY MATERIAL]" : line.replace(secretLine, "$1$2[REDACTED]")).join("\n");
}
function cleanLine(line: string) { return redactSensitiveText(line).slice(0, 500); }

export async function retrieveFindingContext(root: string, finding: { file: string; line: number; description: string; evidence: string }) {
  const words = new Set(`${finding.description} ${finding.evidence} ${finding.file}`.toLowerCase().split(/[^a-z0-9_]+/).filter((word) => word.length > 2));
  const candidates = await collect(root);
  const ranked: { path: string; lines: string[]; score: number; focusLine: number }[] = [];
  for (const absolute of candidates) {
    const path = relative(root, absolute).replaceAll("\\", "/");
    const info = await stat(absolute);
    if (info.size > 1024 * 1024) continue;
    let text: string;
    try { text = await readFile(absolute, "utf8"); } catch { continue; }
    if (text.includes("\u0000")) continue;
    const lines = text.split(/\r?\n/);
    const tokens = `${path} ${lines.join(" ").slice(0, 50000)}`.toLowerCase();
    let score = 0;
    for (const word of words) if (tokens.includes(word)) score++;
    if (path === finding.file) score += 100;
    if (score < 1) continue;
    const focusLine = path === finding.file ? Math.max(1, finding.line) : 1;
    const start = path === finding.file ? Math.max(0, focusLine - 16) : 0;
    const end = path === finding.file ? Math.min(lines.length, focusLine + 15) : Math.min(lines.length, 45);
    ranked.push({ path, lines: lines.slice(start, end).map(cleanLine), score, focusLine: start + 1 });
  }
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  let budget = 7000;
  return ranked.slice(0, 5).map((item) => {
    const block = item.lines.join("\n").slice(0, Math.max(0, budget));
    budget -= block.length;
    return { file: item.path, startLine: item.focusLine, snippet: block };
  }).filter((item) => item.snippet.length > 0);
}

/** Bounded, redacted chunks for local semantic indexing; symlinks are never followed. */
export async function collectCodeChunks(root: string) {
  const chunks: { file: string; startLine: number; snippet: string }[] = [];
  for (const full of (await collect(root)).sort()) {
    if (chunks.length >= 300) break;
    if ((await stat(full)).size > 256_000) continue;
    const raw = await readFile(full, 'utf8');
    if (raw.includes('\0') || /-----BEGIN .*PRIVATE KEY-----/.test(raw)) continue;
    const lines = redactSensitiveText(raw).split(/\r?\n/);
    for (let offset = 0; offset < lines.length && chunks.length < 300; offset += 40) {
      const snippet = lines.slice(offset, offset + 50).join('\n').slice(0, 2400);
      if (snippet.trim()) chunks.push({ file: relative(root, full).replaceAll('\\', '/'), startLine: offset + 1, snippet });
    }
  }
  return chunks;
}
