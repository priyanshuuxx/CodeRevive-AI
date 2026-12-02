export type ScanStage =
  | "Upload"
  | "Understand"
  | "Configure"
  | "Scan"
  | "Execute"
  | "Test"
  | "Investigate"
  | "Fix"
  | "Retest"
  | "Compare"
  | "Export";

export type ProjectSource = "archive" | "github" | "repository";

export interface ProjectIntake {
  source: ProjectSource;
  file?: File;
  repositoryUrl?: string;
}

export interface AnalysisFinding { id: string; severity: "low" | "medium"; rule: string; file: string; line: number; description: string; evidence: string; suggestion: string; confidence: "high" | "medium" }
export interface ProjectManifest { projectName: string; fileCount: number; analyzedSourceFiles: number; linesOfCode: number; languages: string[]; frameworks: string[]; packageManagers?: string[]; entryPoints?: string[]; databaseModels?: string[]; dependencies: string[]; scripts: Record<string, string>; testFiles: number; endpoints: { method: string; path: string; file: string; line: number }[]; environmentVariables: string[]; findings: AnalysisFinding[]; compilerDiagnostics?: { status: "completed" | "skipped"; checkedFiles: number; errors: number; skippedReason?: string }; architecture?: { nodes: { id: string; type: string; label: string; file: string }[]; edges: { from: string; to: string; type: string }[]; cycles?: string[][] }; doctor?: { checks: { id: string; status: "pass" | "warning" | "blocked"; title: string; detail: string; evidence?: string }[]; summary: { pass: number; warning: number; blocked: number }; executionPerformed: boolean }; summary?: { healthScore: number; basis: string; counts: { critical: number; high: number; medium: number; low: number; passed: number; warnings: number; skipped: number; unverified: number }; topPriorities: { id: string; description: string; file: string; line: number }[]; deploymentReadiness: { status: string; detail: string } }; execution: { mode: string; reason: string; lastRun?: { finishedAt: string; checks: { id: string; status: string; detail: string; output?: string }[] } } }
export interface AnalyzedProject { projectId: string; source: ProjectSource; status: string; importedAt: string; originalPreserved: boolean; skippedSymbolicLinks?: number; skippedIgnoredEntries?: number; repository?: string; branch?: string; commit?: string; manifest: ProjectManifest }
export interface Session { token: string; user: { id: string; email: string } }
