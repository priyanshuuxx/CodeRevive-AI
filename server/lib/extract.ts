import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

const MAX_FILES = 10_000;
const MAX_ARCHIVE_ENTRIES = 100_000;
const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const ignoredArchiveDirectories = new Set(["node_modules", ".git", ".venv", "venv", "dist", "build", "coverage", ".next", ".cache"]);

function safeDestination(root: string, zipPath: string) {
  const normalized = zipPath.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) throw new Error("Archive contains an unsafe path.");
  const destination = resolve(root, normalized);
  if (!destination.startsWith(`${resolve(root)}${sep}`) && destination !== resolve(root)) throw new Error("Archive attempts to write outside its workspace.");
  return destination;
}

function shouldSkipArchiveEntry(zipPath: string) {
  return zipPath.replaceAll("\\", "/").split("/").some((part) => ignoredArchiveDirectories.has(part));
}

export async function extractSafely(archivePath: string, destinationRoot: string) {
  await rm(destinationRoot, { recursive: true, force: true });
  await mkdir(destinationRoot, { recursive: true });
  const zip = await new Promise<yauzl.ZipFile>((resolvePromise, reject) => yauzl.open(archivePath, { lazyEntries: true, validateEntrySizes: true }, (error, value) => error || !value ? reject(error ?? new Error("Unable to read archive.")) : resolvePromise(value)));
  let files = 0;
  let entries = 0;
  let bytes = 0;
  let skippedSymbolicLinks = 0;
  let skippedIgnoredEntries = 0;
  await new Promise<void>((resolvePromise, reject) => {
    const fail = (error: Error) => { zip.close(); reject(error); };
    zip.on("error", fail);
    zip.on("entry", (entry: yauzl.Entry) => {
      try {
        if (++entries > MAX_ARCHIVE_ENTRIES) return fail(new Error(`Archive exceeds the ${MAX_ARCHIVE_ENTRIES.toLocaleString()} entry safety limit.`));
        // Validate every path even when it will be skipped, so an ignored folder cannot
        // disguise an unsafe traversal path.
        safeDestination(destinationRoot, entry.fileName);
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        // Never follow or materialize links from an untrusted archive. Skipping them lets
        // normal source archives containing incidental links (for example node_modules/.bin)
        // continue to be analyzed without giving a link access outside the workspace.
        if (type === 0o120000) { skippedSymbolicLinks++; zip.readEntry(); return; }
        if (shouldSkipArchiveEntry(entry.fileName)) { skippedIgnoredEntries++; zip.readEntry(); return; }
        if (++files > MAX_FILES) return fail(new Error(`Archive exceeds the ${MAX_FILES.toLocaleString()} source-file safety limit. Remove generated/dependency folders or split a genuinely larger source project.`));
        bytes += entry.uncompressedSize;
        if (bytes > MAX_UNCOMPRESSED_BYTES) return fail(new Error("Archive exceeds the 200 MB extracted-size safety limit."));
        const target = safeDestination(destinationRoot, entry.fileName);
        if (entry.fileName.endsWith("/")) { mkdir(target, { recursive: true }).then(() => zip.readEntry(), fail); return; }
        mkdir(dirname(target), { recursive: true })
          .then(() => new Promise<NodeJS.ReadableStream>((resolveStream, rejectStream) => zip.openReadStream(entry, (error, stream) => error || !stream ? rejectStream(error ?? new Error("Could not open archive entry.")) : resolveStream(stream))))
          .then((stream) => pipeline(stream, createWriteStream(target)))
          .then(() => zip.readEntry(), fail);
      } catch (error) { fail(error instanceof Error ? error : new Error("Unsafe archive entry.")); }
    });
    zip.on("end", resolvePromise);
    zip.readEntry();
  });
  return { fileCount: files, extractedBytes: bytes, skippedSymbolicLinks, skippedIgnoredEntries };
}
