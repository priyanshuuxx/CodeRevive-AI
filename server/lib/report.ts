export type ReportProject = {
  projectId: string;
  source: string;
  status: string;
  importedAt: string;
  originalPreserved: boolean;
  manifest: {
    projectName: string; fileCount: number; analyzedSourceFiles: number; linesOfCode: number; languages: string[]; frameworks: string[]; dependencies: string[]; scripts: Record<string, string>; testFiles: number; endpoints: { method: string; path: string; file: string; line: number }[]; environmentVariables: string[]; findings: { id: string; severity: string; rule: string; file: string; line: number; description: string; evidence: string; suggestion: string; confidence: string }[]; summary?: { healthScore: number; basis: string; counts: { critical: number; high: number; medium: number; low: number; passed: number; warnings: number; skipped: number; unverified: number }; deploymentReadiness: { status: string; detail: string } }; execution: { mode: string; reason: string; lastRun?: { checks: { id: string; status: string; detail: string }[] } };
  };
};

export function createEngineeringReport(project: ReportProject, repairs: { file: string; status: string; explanation: string; staticVerification?: { status: string; detail: string } }[] = []) {
  const { manifest } = project;
  const findings = manifest.findings.length
    ? manifest.findings.map((finding) => `- **${finding.severity.toUpperCase()}** ${finding.file}:${finding.line} — ${finding.description}\n  - Evidence: ${finding.evidence}\n  - Recommended remediation: ${finding.suggestion}`).join("\n")
    : "No supported static findings were confirmed.";
  const endpoints = manifest.endpoints.length
    ? manifest.endpoints.map((endpoint) => `- ${endpoint.method} ${endpoint.path} — ${endpoint.file}:${endpoint.line}`).join("\n")
    : "No supported routes were detected.";
  const scripts = Object.entries(manifest.scripts).map(([name, command]) => `- ${name}: ${command}`).join("\n") || "No package scripts detected.";
  return `# CodeRevive AI Engineering Report

## Project

- **Name:** ${manifest.projectName}
- **Project ID:** ${project.projectId}
- **Source:** ${project.source}
- **Imported:** ${project.importedAt}
- **Original archive preserved:** ${project.originalPreserved ? "Yes" : "No"}

## Analysis mode

- **Mode:** ${manifest.execution.mode}
- **Status:** ${project.status}
- **Execution note:** ${manifest.execution.reason}

## Executive summary

${manifest.summary ? `- **Project health:** ${manifest.summary.healthScore}/100
- **Confirmed static findings:** ${manifest.summary.counts.medium} medium, ${manifest.summary.counts.low} low; critical/high severity are not claimed without evidence.
- **Passed configuration checks:** ${manifest.summary.counts.passed}; **warnings:** ${manifest.summary.counts.warnings}; **unverified findings:** ${manifest.summary.counts.unverified}.
- **Deployment readiness:** ${manifest.summary.deploymentReadiness.status.replace(/_/g, " ")} — ${manifest.summary.deploymentReadiness.detail}
- **Score rule:** ${manifest.summary.basis}` : "Health score and readiness were not available for this historical analysis. Re-run static analysis to generate them."}

## Project manifest

- **Archive files:** ${manifest.fileCount}
- **Source files analyzed:** ${manifest.analyzedSourceFiles}
- **Lines of code:** ${manifest.linesOfCode}
- **Test files discovered:** ${manifest.testFiles}
- **Languages:** ${manifest.languages.join(", ") || "Not detected"}
- **Frameworks:** ${manifest.frameworks.join(", ") || "Not detected"}
- **Environment variables referenced:** ${manifest.environmentVariables.join(", ") || "None detected"}

## Scripts

${scripts}

## Endpoints

${endpoints}

## Confirmed static findings

${findings}

## Repair activity

${repairs.length ? repairs.map((repair) => `- **${repair.status.replace(/_/g, " ")}** ${repair.file} — ${repair.explanation}${repair.staticVerification ? `\n  - Static check: ${repair.staticVerification.detail}` : ""}`).join("\n") : "No repair proposals are recorded."}

Applied proposals remain unverified until the appropriate build, test, and regression checks pass in a safe worker.

## Verification boundary

${manifest.execution.lastRun?.checks.map(check => `- ${check.id}: ${check.status}. ${check.detail}`).join("\n") || "No isolated runtime checks have been recorded."}
`;
}
