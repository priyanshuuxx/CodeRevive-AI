import type { ProjectIntake } from "../types";

const acceptedArchiveTypes = ["application/zip", "application/x-zip-compressed"];

export function validateIntake(intake: ProjectIntake): string | undefined {
  if (intake.source === "archive") {
    if (!intake.file) return "Choose a ZIP archive to continue.";
    const isZip = intake.file.name.toLowerCase().endsWith(".zip") || acceptedArchiveTypes.includes(intake.file.type);
    if (!isZip) return "Only .zip project archives are supported for upload.";
    if (intake.file.size === 0) return "The selected archive is empty.";
    return undefined;
  }

  if (!intake.repositoryUrl) return "Enter a GitHub repository URL to continue.";
  try {
    const url = new URL(intake.repositoryUrl);
    if (url.hostname !== "github.com") return "Use a github.com repository URL.";
  } catch {
    return "Enter a valid GitHub repository URL.";
  }
}

export function formatBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
