import { ChangeEvent, DragEvent, FormEvent, useEffect, useRef, useState } from "react";
import { formatBytes, validateIntake } from "./lib/intake";
import type { AnalyzedProject, ProjectIntake, ProjectSource, ScanStage, Session } from "./types";

const stages: ScanStage[] = ["Upload", "Understand", "Configure", "Scan", "Execute", "Test", "Investigate", "Fix", "Retest", "Compare", "Export"];
type RepairProposal = { id: string; findingId: string; file: string; explanation: string; testSuggestions: string[]; original: string; replacement: string; status: "proposed" | "rejected" | "applied_unverified" | "verified" | "verification_failed" | "rolled_back"; staticVerification?: { status: "passed" | "failed"; detail: string }; runtimeVerification?: { checks: { id: string; status: string; detail: string }[] } };

function Mark({ children }: { children: string }) {
  return <span className="mark" aria-hidden="true">{children}</span>;
}

function uploadArchive(url: string, body: FormData, token: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  return new Promise<Response>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100)); };
    request.onload = () => resolve(new Response(request.responseText, { status: request.status, headers: { "Content-Type": request.getResponseHeader("Content-Type") ?? "application/json" } }));
    request.onerror = () => reject(new Error("The project upload could not reach the API."));
    request.onabort = () => reject(new DOMException("Upload cancelled.", "AbortError"));
    signal.addEventListener("abort", () => request.abort(), { once: true });
    request.send(body);
  });
}

function describeIntakeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Could not prepare the project.";
  if (message.includes("Symbolic links are not permitted")) {
    return "This ZIP contains a symbolic link (often inside node_modules, .venv, or a linked folder). Upload a source-only ZIP without node_modules, .git, build output, virtual environments, or shortcut/link files.";
  }
  return message;
}

export default function App() {
  const [session, setSession] = useState<Session | null>(() => { try { return JSON.parse(localStorage.getItem("coderevive-session") ?? "null") as Session | null; } catch { return null; } });
  const [profileEmail, setProfileEmail] = useState(() => session?.user.email ?? "");
  const [profilePassword, setProfilePassword] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [source, setSource] = useState<ProjectSource>("archive");
  const [file, setFile] = useState<File>();
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [repositoryBranch, setRepositoryBranch] = useState("main");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [project, setProject] = useState<AnalyzedProject>();
  const [githubStatus, setGithubStatus] = useState<{ configured: boolean; connected?: boolean; login?: string }>();
  const [aiConfigured, setAiConfigured] = useState(false);
  const [aiProvider, setAiProvider] = useState<string>("configured AI model");
  const [aiConsent, setAiConsent] = useState(false);
  const [aiBusy, setAiBusy] = useState<string>();
  const [aiResults, setAiResults] = useState<Record<string, { rootCause: string; confidence: string; reasoning: string; fixPlan: string[]; testSuggestions: string[]; verified: boolean }>>({});
  const [repairs, setRepairs] = useState<RepairProposal[]>([]);
  const [repairBusy, setRepairBusy] = useState<string>();
  const [repositories, setRepositories] = useState<{ fullName: string; private: boolean; defaultBranch: string }[]>([]);
  const [selectedRepository, setSelectedRepository] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [selectedBranch, setSelectedBranch] = useState("");
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [savedProjects, setSavedProjects] = useState<{ id: string; name: string; source: string; status: string }[]>([]);
  const [scanStatus, setScanStatus] = useState<{ scanId: string; projectId: string; status: string; progress?: { stage?: string }; result?: { findings: number; analyzedSourceFiles: number }; error?: string }>();
  const [findingQuery, setFindingQuery] = useState("");
  const [findingSeverity, setFindingSeverity] = useState<"all" | "low" | "medium">("all");
  const [findingPage, setFindingPage] = useState(0);
  const [reportMode, setReportMode] = useState<"beginner" | "developer">("beginner");
  const [isDragging, setIsDragging] = useState(false);
  const [intakeBusy, setIntakeBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>();
  const [resyncBusy, setResyncBusy] = useState(false);
  const [projectFiles, setProjectFiles] = useState<{ path: string; size: number }[]>([]);
  const [selectedProjectFile, setSelectedProjectFile] = useState<{ path: string; size: number; content: string }>();
  const picker = useRef<HTMLInputElement>(null);
  const intakeController = useRef<AbortController | undefined>(undefined);

  const selectFile = (candidate?: File) => {
    setError(undefined);
    setNotice(undefined);
    if (candidate) setFile(candidate);
  };
  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => selectFile(event.target.files?.[0]);
  const dropFile = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    selectFile(event.dataTransfer.files?.[0]);
  };
  const startScan = async () => {
    const intake: ProjectIntake = { source, file, repositoryUrl };
    const message = validateIntake(intake);
    if (message) return setError(message);
    setError(undefined);
    setNotice("Creating an isolated project copy…");
    setIntakeBusy(true); setUploadProgress(source === "archive" ? 0 : undefined);
    const controller = new AbortController(); intakeController.current = controller;
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      let response: Response;
      if (source === "archive") {
        const body = new FormData();
        body.append("archive", file!);
        response = await uploadArchive(`${baseUrl}/api/projects/intake/archive`, body, session?.token ?? "", controller.signal, setUploadProgress);
      } else {
        response = await fetch(`${baseUrl}/api/projects/intake/repository`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ repositoryUrl, branch: repositoryBranch }), signal: controller.signal });
      }
      const payload = await response.json() as AnalyzedProject & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Could not prepare the project.");
      setProject(payload);
      void refreshProjects();
      const skippedLinks = payload.skippedSymbolicLinks ?? 0;
      const skippedEntries = payload.skippedIgnoredEntries ?? 0;
      const linkNotice = skippedLinks ? ` ${skippedLinks} symbolic link${skippedLinks === 1 ? " was" : "s were"} safely ignored.` : "";
      const ignoredNotice = skippedEntries ? ` ${skippedEntries} generated or dependency entr${skippedEntries === 1 ? "y was" : "ies were"} skipped.` : "";
      setNotice(source === "archive" ? `Project ${payload.projectId?.slice(0, 8)} is preserved and ready for isolated analysis.${linkNotice}${ignoredNotice}` : `Imported ${payload.manifest.projectName} for static analysis. Commit: ${(payload as AnalyzedProject & { commit?: string }).commit ?? "not reported"}.${linkNotice}${ignoredNotice}`);
    } catch (caught) {
      setNotice(undefined);
      if (caught instanceof DOMException && caught.name === "AbortError") setNotice("Project intake cancelled.");
      else setError(describeIntakeError(caught));
    } finally { setIntakeBusy(false); setUploadProgress(undefined); intakeController.current = undefined; }
  };
  const cancelIntake = () => intakeController.current?.abort();
  const download = async (kind: "pdf" | "report" | "json" | "original" | "findings" | "repaired") => {
    if (!project) return;
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const path = kind === "pdf" ? "report.pdf" : kind === "report" ? "report" : kind === "json" ? "report.json" : kind === "findings" ? "findings.csv" : kind === "repaired" ? "export/repaired" : "export/original";
      const response = await fetch(`${baseUrl}/api/projects/${project.projectId}/${path}`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      if (!response.ok) throw new Error("The requested export is unavailable.");
      const blob = await response.blob(); const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = kind === "pdf" ? "engineering-report.pdf" : kind === "report" ? "engineering-report.md" : kind === "json" ? "engineering-report.json" : kind === "findings" ? "findings.csv" : kind === "repaired" ? "repaired-project.zip" : "original-project.zip"; anchor.click(); URL.revokeObjectURL(url);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not export the project."); }
  };
  const openProjectFile = async (path: string) => {
    if (!project) return;
    setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/file?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      const payload = await response.json() as { path: string; size: number; content: string; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Could not read this file.");
      setSelectedProjectFile(payload);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not read this file."); }
  };
  const connectGithub = async () => {
    try { const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${baseUrl}/api/auth/github/start`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); const payload = await response.json() as { authorizationUrl?: string; error?: string }; if (!response.ok || !payload.authorizationUrl) throw new Error(payload.error ?? "Could not start GitHub connection."); window.location.assign(payload.authorizationUrl); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not start GitHub connection."); }
  };
  const loadRepositories = async () => { setLoadingRepos(true); setError(undefined); try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/github/repositories`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); const payload = await response.json() as typeof repositories & { error?: string }; if (!response.ok) throw new Error(payload.error ?? "Could not load repositories."); setRepositories(payload); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load repositories."); } finally { setLoadingRepos(false); } };
  const chooseRepository = async (fullName: string) => { setSelectedRepository(fullName); setSelectedBranch(""); setBranches([]); if (!fullName) return; try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const [owner, repo] = fullName.split("/"); const response = await fetch(`${base}/api/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); const payload = await response.json() as { name: string }[] & { error?: string }; if (!response.ok) throw new Error(payload.error ?? "Could not load branches."); setBranches(payload.map((item) => item.name)); setSelectedBranch(payload[0]?.name ?? ""); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load branches."); } };
  const importSelectedRepository = async () => { if (!selectedRepository || !selectedBranch) return; setNotice("Downloading selected branch and analyzing it safely…"); setError(undefined); try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects/intake/repository`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ fullName: selectedRepository, branch: selectedBranch }) }); const payload = await response.json() as AnalyzedProject & { error?: string }; if (!response.ok) throw new Error(payload.error ?? "Repository import failed."); setProject(payload); void refreshProjects(); setNotice(`Imported ${selectedRepository} (${selectedBranch}) for static analysis.`); } catch (caught) { setNotice(undefined); setError(caught instanceof Error ? caught.message : "Repository import failed."); } };
  const refreshProjects = async () => { try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); if (response.ok) setSavedProjects(await response.json() as typeof savedProjects); } catch { /* projects are supplementary to the current intake */ } };
  const openSavedProject = async (id: string) => { try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects/${id}`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); const payload = await response.json() as AnalyzedProject & { error?: string }; if (!response.ok) throw new Error(payload.error ?? "Could not open project."); setProject(payload); setError(undefined); setNotice(undefined); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open project."); } };
  const resyncProject = async () => {
    if (!project || project.source !== "repository" || !window.confirm("Synchronize this project from its saved GitHub branch? The current working copy will be replaced, and the previous imported archive will be retained.")) return;
    setResyncBusy(true); setError(undefined); setNotice("Downloading and validating the latest repository archive…");
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/resync`, { method: "POST", headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      const payload = await response.json() as AnalyzedProject & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Repository synchronization failed.");
      setProject(payload); setRepairs([]); setNotice(`Synchronized ${payload.repository ?? payload.manifest.projectName} at ${payload.commit?.slice(0, 12) ?? payload.branch ?? "the saved branch"}.`); void refreshProjects();
    } catch (caught) { setNotice(undefined); setError(caught instanceof Error ? caught.message : "Repository synchronization failed."); }
    finally { setResyncBusy(false); }
  };
  const deleteSavedProject = async (id: string) => { if (!window.confirm("Delete this project and its stored source archive? This cannot be undone.")) return; try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${session?.token ?? ""}` } }); if (!response.ok) throw new Error("Could not delete project."); setSavedProjects((items) => items.filter((item) => item.id !== id)); if (project?.projectId === id) setProject(undefined); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not delete project."); } };
  const signOut = async () => {
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
    } catch {
      // Clear the local session even when the API is unreachable.
    } finally {
      localStorage.removeItem("coderevive-session");
      setSession(null);
      setProject(undefined);
      setSavedProjects([]);
    }
  };
  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session) return;
    setProfileBusy(true); setError(undefined); setNotice(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/account/profile`, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` }, body: JSON.stringify({ email: profileEmail, password: profilePassword }) });
      const payload = await response.json() as Session & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Profile update failed.");
      localStorage.setItem("coderevive-session", JSON.stringify(payload));
      setSession(payload); setProfileEmail(payload.user.email); setProfilePassword(""); setNotice("Account email updated.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Profile update failed."); }
    finally { setProfileBusy(false); }
  };
  const runStaticScan = async () => { if (!project) return; setError(undefined); try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects/${project.projectId}/scans`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ mode: "static" }) }); const payload = await response.json() as { scanId?: string; status?: string; error?: string }; if (!response.ok || !payload.scanId) throw new Error(payload.error ?? "Could not queue the scan. Start the static worker and try again."); setScanStatus({ scanId: payload.scanId, projectId: project.projectId, status: payload.status ?? "queued" }); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not queue the scan."); } };
  const runHardenedChecks = async () => { if (!project) return; setError(undefined); try { const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001"; const response = await fetch(`${base}/api/projects/${project.projectId}/scans`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ mode: "dynamic" }) }); const payload = await response.json() as { scanId?: string; status?: string; error?: string }; if (!response.ok || !payload.scanId) throw new Error(payload.error ?? "Could not start hardened checks."); setScanStatus({ scanId: payload.scanId, projectId: project.projectId, status: payload.status ?? "active" }); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not start hardened checks."); } };
  const deleteAccount = async () => {
    if (!window.confirm("Delete your CodeRevive account, imported source archives, projects, and GitHub connection? This cannot be undone.")) return;
    const password = window.prompt("Enter your password to confirm account deletion.");
    if (!password) return;
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/account`, { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ password }) });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Account deletion failed.");
      localStorage.removeItem("coderevive-session"); setSession(null); setProject(undefined); setSavedProjects([]);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Account deletion failed."); }
  };
  const askAi = async (findingId: string) => {
    if (!aiConsent) { setError("Check the source-sharing consent box before requesting an AI investigation."); return; }
    setAiBusy(findingId); setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project?.projectId}/findings/${encodeURIComponent(findingId)}/ai-investigation`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ consent: true }) });
      const payload = await response.json() as typeof aiResults[string] & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "AI investigation failed.");
      setAiResults((results) => ({ ...results, [findingId]: payload }));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "AI investigation failed."); }
    finally { setAiBusy(undefined); }
  };
  const proposeRepair = async (findingId: string) => {
    if (!aiConsent) { setError("Enable the redacted source-sharing consent before requesting a repair proposal."); return; }
    setRepairBusy(findingId); setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project?.projectId}/findings/${encodeURIComponent(findingId)}/repairs`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.token ?? ""}` }, body: JSON.stringify({ consent: true }) });
      const payload = await response.json() as { repair?: RepairProposal; error?: string };
      if (!response.ok || !payload.repair) throw new Error(payload.error ?? "Could not propose a repair.");
      setRepairs((items) => [payload.repair!, ...items.filter((item) => item.id !== payload.repair!.id)]);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not propose a repair."); }
    finally { setRepairBusy(undefined); }
  };
  const downloadRepairPatch = async (repairId: string) => {
    if (!project) return;
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/repairs/${encodeURIComponent(repairId)}/patch`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      if (!response.ok) throw new Error("Could not export this repair patch.");
      const blob = await response.blob(), url = URL.createObjectURL(blob), anchor = document.createElement("a");
      anchor.href = url; anchor.download = "repair.patch"; anchor.click(); URL.revokeObjectURL(url);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not export this repair patch."); }
  };
  const acceptRepair = async (repairId: string) => {
    if (!project) return;
    setRepairBusy(repairId); setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/repairs/${encodeURIComponent(repairId)}/approve`, { method: "POST", headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      const payload = await response.json() as { repair?: RepairProposal; manifest?: AnalyzedProject["manifest"]; fullyVerified?: boolean; executionError?: string; error?: string };
      if (!response.ok || !payload.repair || !payload.manifest) throw new Error(payload.error ?? "Could not apply the proposal.");
      setRepairs((items) => items.map((item) => item.id === repairId ? payload.repair! : item));
      setProject((current) => current?.projectId === project.projectId ? { ...current, manifest: payload.manifest!, status: payload.repair!.status } : current);
      setNotice(payload.fullyVerified ? "Repair applied and its available build and test checks passed inside gVisor." : payload.repair.status === "verification_failed" ? "Repair verification failed. Review the recorded checks or roll it back." : payload.executionError ? `Repair applied, but runtime verification could not finish: ${payload.executionError}` : "Applied to the isolated working copy. Full runtime verification was unavailable.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not apply the proposal."); }
    finally { setRepairBusy(undefined); }
  };
  const rollbackRepairAction = async (repairId: string) => {
    if (!project) return;
    setRepairBusy(repairId); setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/repairs/${encodeURIComponent(repairId)}/rollback`, { method: "POST", headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      const payload = await response.json() as { repair?: RepairProposal; manifest?: AnalyzedProject["manifest"]; error?: string };
      if (!response.ok || !payload.repair || !payload.manifest) throw new Error(payload.error ?? "Could not roll back the repair.");
      setRepairs((items) => items.map((item) => item.id === repairId ? payload.repair! : item));
      setProject((current) => current?.projectId === project.projectId ? { ...current, manifest: payload.manifest!, status: "repair_rolled_back" } : current);
      setNotice("The working copy was restored to the pre-repair file.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not roll back the repair."); }
    finally { setRepairBusy(undefined); }
  };
  const rejectRepairAction = async (repairId: string) => {
    if (!project) return;
    setRepairBusy(repairId); setError(undefined);
    try {
      const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${base}/api/projects/${project.projectId}/repairs/${encodeURIComponent(repairId)}/reject`, { method: "POST", headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      const payload = await response.json() as { repair?: RepairProposal; error?: string };
      if (!response.ok || !payload.repair) throw new Error(payload.error ?? "Could not reject the proposal.");
      setRepairs((items) => items.map((item) => item.id === repairId ? payload.repair! : item));
      setNotice("Repair proposal rejected. The working copy was not changed.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not reject the proposal."); }
    finally { setRepairBusy(undefined); }
  };
  const refreshGithub = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      const response = await fetch(`${baseUrl}/api/integrations`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
      if (response.status === 401) { localStorage.removeItem("coderevive-session"); setSession(null); return; }
      if (!response.ok) throw new Error("Could not check GitHub setup.");
      const value = await response.json() as { github: { configured: boolean; connected?: boolean; login?: string }; ai: { configured: boolean; provider?: string | null; local?: boolean } };
      setGithubStatus(value.github);
      setAiConfigured(value.ai.configured);
      setAiProvider(value.ai.local ? "local Ollama model" : value.ai.provider === "gemini" ? "Gemini" : "configured AI model");
      return value.github;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not check GitHub setup.");
    }
  };
  useEffect(() => {
    if (!session) return;
    void refreshProjects();
    const oauthResult = new URLSearchParams(window.location.search).get("github");
    if (oauthResult) {
      window.history.replaceState({}, "", window.location.pathname);
      if (oauthResult === "connected") setNotice("GitHub connected. You can now load your repositories.");
      else setError("GitHub connection did not finish. Check the OAuth callback URL and try again.");
    }
    void refreshGithub();
  }, [session?.token]);
  useEffect(() => {
    if (!session || !project) { setRepairs([]); return; }
    let active = true;
    const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
    void fetch(`${base}/api/projects/${project.projectId}/repairs`, { headers: { Authorization: `Bearer ${session.token}` } })
      .then(async (response) => response.ok ? response.json() as Promise<RepairProposal[]> : [])
      .then((items) => { if (active) setRepairs(items); })
      .catch(() => { if (active) setRepairs([]); });
    return () => { active = false; };
  }, [project?.projectId, session?.token]);
  useEffect(() => {
    setSelectedProjectFile(undefined);
    if (!session || !project) { setProjectFiles([]); return; }
    let active = true;
    const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
    void fetch(`${base}/api/projects/${project.projectId}/files`, { headers: { Authorization: `Bearer ${session.token}` } })
      .then(async (response) => response.ok ? response.json() as Promise<{ path: string; size: number }[]> : [])
      .then((files) => { if (active) setProjectFiles(files); })
      .catch(() => { if (active) setProjectFiles([]); });
    return () => { active = false; };
  }, [project?.projectId, session?.token]);
  useEffect(() => {
    if (!scanStatus || !["waiting", "active", "delayed", "waiting-children", "queued"].includes(scanStatus.status)) return;
    const poll = async () => {
      try {
        const base = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
        const response = await fetch(`${base}/api/scans/${scanStatus.scanId}`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
        const value = await response.json() as typeof scanStatus & { error?: string };
        if (response.ok) {
          setScanStatus(value);
          if (value.status === "completed") {
            const projectResponse = await fetch(`${base}/api/projects/${scanStatus.projectId}`, { headers: { Authorization: `Bearer ${session?.token ?? ""}` } });
            if (projectResponse.ok) setProject(await projectResponse.json() as AnalyzedProject);
            void refreshProjects();
          }
        }
        else if (value.error) setScanStatus({ ...scanStatus, status: "failed", error: value.error });
      } catch { /* next poll retries a temporary transport failure */ }
    };
    void poll();
    const timer = window.setInterval(poll, 1200);
    return () => window.clearInterval(timer);
  }, [scanStatus?.scanId, scanStatus?.status, session?.token]);

  const filteredFindings = (project?.manifest.findings ?? []).filter((finding) => {
    const matchesSeverity = findingSeverity === "all" || finding.severity === findingSeverity;
    const query = findingQuery.trim().toLowerCase();
    const matchesQuery = !query || `${finding.description} ${finding.file} ${finding.rule} ${finding.evidence}`.toLowerCase().includes(query);
    return matchesSeverity && matchesQuery;
  });
  const findingPageSize = 8;
  const findingPageCount = Math.max(1, Math.ceil(filteredFindings.length / findingPageSize));
  const pageFindings = filteredFindings.slice(findingPage * findingPageSize, (findingPage + 1) * findingPageSize);

  if (!session) return <AuthScreen onAuthenticated={(next) => { localStorage.setItem("coderevive-session", JSON.stringify(next)); setSession(next); }} />;

  return (
    <main className="shell">
      <nav className="sidebar" aria-label="Primary navigation">
        <div className="brand"><span className="brand-sigil">⌁</span><span>CodeRevive<em> AI</em></span></div>
        <div className="workspace-label">WORKSPACE</div>
        <a className="nav-link active" href="#new-scan"><Mark>+</Mark> New scan</a>
        <a className="nav-link" href="#projects"><Mark>◫</Mark> Projects</a>
        <a className="nav-link" href="#reports"><Mark>▤</Mark> Reports</a>
        <div className="sidebar-bottom">
          <a className="nav-link" href="#settings"><Mark>⚙</Mark> Settings</a>
          <div className="user"><span className="avatar">{session.user.email.slice(0, 2).toUpperCase()}</span><span><strong>{session.user.email.split("@")[0]}</strong><small>Personal workspace</small></span><button className="signout" onClick={() => void signOut()}>Sign out</button></div>
        </div>
      </nav>

      <section className="content" id="new-scan">
        <header className="topbar"><div><span className="eyebrow">CODE QUALITY WORKSPACE</span><h1>Project scan</h1><p>Import a codebase to inventory its structure, inspect configuration and run evidence-based static checks.</p></div><div className="secure"><span>●</span><div><strong>Static analysis mode</strong><small>Imported scripts are not executed.</small></div></div></header>

        <section className="workflow" aria-label="Scan workflow">
          {stages.map((stage, index) => {
            const blocked = ["Execute", "Test", "Fix", "Retest", "Compare"].includes(stage);
            const complete = Boolean(project) && ["Upload", "Understand", "Configure", "Scan"].includes(stage);
            const active = !project && stage === "Upload";
            return <div className={`step ${blocked ? "step-blocked" : ""}`} key={stage} title={blocked ? "Requires a hardened isolated runner; not run" : complete ? "Completed using actual imported project data" : undefined}><span className={`step-number ${active ? "current" : complete ? "complete" : blocked ? "blocked" : ""}`}>{blocked ? "–" : index + 1}</span><span>{stage}{blocked && <small>blocked</small>}</span>{index < stages.length - 1 && <b />}</div>;
          })}
        </section>

        <section className="intake-grid">
          <article className="intake-card">
            <div className="card-heading"><span className="eyebrow">PROJECT SOURCE</span><h2>How would you like to begin?</h2></div>
            <div className="source-toggle" role="tablist" aria-label="Project source">
              <button className={source === "archive" ? "selected" : ""} onClick={() => { setSource("archive"); setError(undefined); }} role="tab" aria-selected={source === "archive"}><Mark>↥</Mark><span>Upload archive<small>ZIP file from your computer</small></span></button>
              <button className={source === "github" ? "selected" : ""} onClick={() => { setSource("github"); setError(undefined); }} role="tab" aria-selected={source === "github"}><Mark>⌘</Mark><span>GitHub repository<small>Public or authorized private repo</small></span></button>
            </div>

            {source === "archive" ? <div className={`dropzone ${isDragging ? "dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setIsDragging(true); }} onDragLeave={() => setIsDragging(false)} onDrop={dropFile} onClick={() => picker.current?.click()} role="button" tabIndex={0} onKeyDown={(event) => event.key === "Enter" && picker.current?.click()}>
              <input ref={picker} type="file" accept=".zip,application/zip" onChange={chooseFile} />
              {file ? <><span className="file-icon">▣</span><strong>{file.name}</strong><small>{formatBytes(file.size)} · Ready for intake</small><button onClick={(event) => { event.stopPropagation(); setFile(undefined); }} className="remove">Remove</button></> : <><span className="upload-icon">↥</span><strong>Drop your project here</strong><small>or <u>browse files</u> to choose a ZIP archive</small><small className="muted">Maximum size 500 MB · Source-only ZIPs: exclude node_modules, .git, .venv, build output, and shortcut/link files.</small></>}
            </div> : <div className="repository">
              <span>Import a public repository without connecting GitHub</span>
              <label>Repository URL<input type="url" value={repositoryUrl} onChange={(event) => setRepositoryUrl(event.target.value)} placeholder="https://github.com/owner/repository" /></label>
              <label>Branch<input value={repositoryBranch} onChange={(event) => setRepositoryBranch(event.target.value)} maxLength={255} /></label>
              <button className="primary" onClick={() => void startScan()} disabled={intakeBusy || !repositoryUrl.trim() || !repositoryBranch.trim()}>{intakeBusy ? "Importing…" : "Import public repository →"}</button>{intakeBusy && <button className="secondary" onClick={cancelIntake}>Cancel import</button>}
              <hr />
              {githubStatus?.connected ? <><span>Or choose a private/authorized repository</span><button className="secondary" onClick={loadRepositories} disabled={loadingRepos}>{loadingRepos ? "Loading…" : "Load my repositories"}</button>{repositories.length > 0 && <><select value={selectedRepository} onChange={(event) => void chooseRepository(event.target.value)}><option value="">Select a repository</option>{repositories.map((repo) => <option key={repo.fullName} value={repo.fullName}>{repo.fullName}{repo.private ? " · private" : ""}</option>)}</select>{branches.length > 0 && <select value={selectedBranch} onChange={(event) => setSelectedBranch(event.target.value)}>{branches.map((branch) => <option key={branch}>{branch}</option>)}</select>}<button className="primary" disabled={!selectedBranch} onClick={() => void importSelectedRepository()}>Import selected branch →</button></>}</> : <><p>Connect GitHub only when you need private repository access.</p><button className="secondary" disabled={!githubStatus?.configured} onClick={connectGithub}>Connect GitHub</button></>}
            </div>}
            {error && <p className="message error" role="alert">{error}</p>}
            {notice && <p className="message notice" role="status">{notice}</p>}
        {source === "archive" && <><button className="primary" disabled={intakeBusy} onClick={startScan}>{intakeBusy ? uploadProgress === 100 ? "Analyzing uploaded project…" : `Uploading… ${uploadProgress ?? 0}%` : <>Analyze uploaded project <span>→</span></>}</button>{intakeBusy && <button className="secondary" onClick={cancelIntake}>Cancel upload</button>}</>}
          </article>

          <aside className="info-panel">
            <span className="eyebrow">WHAT HAPPENS NEXT</span>
            <ol><li><span>01</span><div><strong>Understand the codebase</strong><p>Detect languages, frameworks, dependencies, architecture and configuration needs.</p></div></li><li><span>02</span><div><strong>Test under real conditions</strong><p>Build, run existing tests, analyze source and exercise supported application paths.</p></div></li><li><span>03</span><div><strong>Verify every repair</strong><p>Proposed changes are applied only to an isolated copy and retested for regressions.</p></div></li></ol>
            <div className="supported"><span>SUPPORTED TODAY</span><p>JavaScript · TypeScript · React · Vite · Node.js · Express · npm projects</p></div>
          </aside>
        </section>
        <section className="integration-card"><div><span className="eyebrow">GITHUB IMPORT</span><h2>{githubStatus?.connected ? `Connected as ${githubStatus.login}` : "Connect GitHub for repository imports"}</h2><p>Connection is read-only. CodeRevive never pushes changes automatically.</p></div>{githubStatus?.connected ? <span className="analysis-state">Connected</span> : <button className="secondary" disabled={!githubStatus?.configured} onClick={connectGithub}>{githubStatus ? githubStatus.configured ? "Connect GitHub" : "OAuth is not configured" : "Checking GitHub setup…"}</button>}</section>
        <section className="settings-card" id="settings"><div><span className="eyebrow">ACCOUNT SETTINGS</span><h2>Profile</h2><p>Update the email used for this account. Confirm with your password.</p><form onSubmit={(event) => void saveProfile(event)}><label>Email<input type="email" required value={profileEmail} onChange={(event) => setProfileEmail(event.target.value)} autoComplete="email" /></label><label>Current password<input type="password" required minLength={12} value={profilePassword} onChange={(event) => setProfilePassword(event.target.value)} autoComplete="current-password" /></label><button className="secondary" disabled={profileBusy}>{profileBusy ? "Saving…" : "Save profile"}</button></form><p>Account deletion removes owned project archives and the stored GitHub OAuth token, and revokes existing login tokens.</p></div><button className="project-delete" onClick={() => void deleteAccount()}>Delete account</button></section>
        <section className="saved-projects" id="projects"><div className="section-heading"><div><span className="eyebrow">YOUR WORKSPACE</span><h2>Recent projects</h2></div><button className="secondary" onClick={() => void refreshProjects()}>Refresh</button></div>{savedProjects.length ? <ul>{savedProjects.map((item) => <li key={item.id}><button className="project-open" onClick={() => void openSavedProject(item.id)}><strong>{item.name}</strong><small>{item.source} · {item.status}</small></button><button className="project-delete" aria-label={`Delete ${item.name}`} onClick={() => void deleteSavedProject(item.id)}>Delete</button></li>)}</ul> : <p className="empty">Imported projects will appear here.</p>}</section>
        {project && <section className="results" id="reports">
          {project.manifest.execution.lastRun && <div className="result-block">
            <h3>Isolated build and test results</h3>
            <small>{new Date(project.manifest.execution.lastRun.finishedAt).toLocaleString()}</small>
            {project.manifest.execution.lastRun.checks.map(check => <div key={check.id}>
              <strong>{check.id} · {check.status}</strong><p>{check.detail}</p>
              {check.output && <details><summary>Command output</summary><pre>{check.output}</pre></details>}
            </div>)}
          </div>}
          <div className="results-header"><div><span className="eyebrow">ANALYSIS COMPLETE</span><h2>{project.manifest.projectName}</h2><p>Static analysis is complete. Build and test checks run only when you start the isolated gVisor worker.</p>{scanStatus?.projectId === project.projectId && <p className="scan-live" role="status">Scan: {scanStatus.status}{scanStatus.progress?.stage ? ` · ${scanStatus.progress.stage.replace(/_/g, " ")}` : ""}{scanStatus.result ? " · completed with recorded evidence" : ""}{scanStatus.error ? ` · ${scanStatus.error}` : ""}</p>}</div><div className="result-actions"><button className="secondary" onClick={() => void runStaticScan()} disabled={scanStatus?.projectId === project.projectId && ["waiting", "active", "queued"].includes(scanStatus.status)}>Run static scan again</button><button className="secondary" onClick={() => void runHardenedChecks()} disabled={scanStatus?.projectId === project.projectId && ["waiting", "active", "queued"].includes(scanStatus.status)}>Run isolated build and tests</button>{project.source === "repository" && <button className="secondary" disabled={resyncBusy} onClick={() => void resyncProject()}>{resyncBusy ? "Synchronizing…" : "Sync repository"}</button>}<span className="analysis-state">gVisor worker</span><button onClick={() => download("report")}>Download report</button><button onClick={() => download("pdf")}>Download PDF</button><button onClick={() => download("json")}>Export JSON</button><button onClick={() => download("findings")}>Export findings CSV</button><button onClick={() => download("original")}>Download original</button>{repairs.some((repair) => repair.status === "applied_unverified" || repair.status === "verified") && <button onClick={() => download("repaired")}>Download repaired ZIP</button>}</div></div>
          <div className="report-mode" role="group" aria-label="Report mode"><button className={reportMode === "beginner" ? "selected" : "secondary"} onClick={() => setReportMode("beginner")}>Beginner mode</button><button className={reportMode === "developer" ? "selected" : "secondary"} onClick={() => setReportMode("developer")}>Developer mode</button></div>
          {project.manifest.summary && <section className="health-dashboard"><div className="health-score"><strong>{project.manifest.summary.healthScore}</strong><span>Health score / 100</span><small>{project.manifest.summary.basis}</small></div><div><h3>{reportMode === "beginner" ? "What this report means" : "Verification status"}</h3><p>{reportMode === "beginner" ? "This score reflects confirmed static checks only. It does not claim that the application has been run or that every bug has been found." : project.manifest.summary.deploymentReadiness.detail}</p><div className="chips"><span>Passed {project.manifest.summary.counts.passed}</span><span>Warnings {project.manifest.summary.counts.warnings}</span><span>Medium {project.manifest.summary.counts.medium}</span><span>Unverified {project.manifest.summary.counts.unverified}</span></div></div><div><h3>Top priorities</h3>{project.manifest.summary.topPriorities.length ? project.manifest.summary.topPriorities.map(item => <p key={item.id}><strong>{item.description}</strong><small>{item.file}:{item.line}</small></p>) : <p>No medium-severity static findings were confirmed.</p>}</div></section>}
          <div className="metrics"><div><b>{project.manifest.fileCount.toLocaleString()}</b><span>archive files</span></div><div><b>{project.manifest.analyzedSourceFiles.toLocaleString()}</b><span>source files analyzed</span></div><div><b>{project.manifest.linesOfCode.toLocaleString()}</b><span>lines of code</span></div><div><b>{project.manifest.testFiles.toLocaleString()}</b><span>test files found</span></div><div><b>{project.manifest.endpoints.length}</b><span>API endpoints found</span></div></div>
          <div className="result-block file-explorer"><div className="section-heading"><div><h3>Project files</h3><p>Read-only working-copy explorer. Secret, generated, dependency, binary, and oversized files are excluded.</p></div><span>{projectFiles.length} visible</span></div>{projectFiles.length ? <div className="file-explorer-grid"><div className="file-list">{projectFiles.map((item) => <button className={selectedProjectFile?.path === item.path ? "selected" : ""} key={item.path} onClick={() => void openProjectFile(item.path)}><code>{item.path}</code><small>{formatBytes(item.size)}</small></button>)}</div><div className="file-preview">{selectedProjectFile ? <><div><strong>{selectedProjectFile.path}</strong><small>{formatBytes(selectedProjectFile.size)}</small></div><pre>{selectedProjectFile.content}</pre></> : <p className="empty">Choose a file to inspect its current working-copy content.</p>}</div></div> : <p className="empty">No safe text files are available for preview.</p>}</div>
          <div className="results-grid">
            <div className="result-block"><h3>Detected stack</h3><div className="chips">{[...project.manifest.languages, ...project.manifest.frameworks, ...(project.manifest.packageManagers ?? [])].map((item) => <span key={item}>{item}</span>)}</div><h3>Entry points</h3>{project.manifest.entryPoints?.length ? <div className="chips">{project.manifest.entryPoints.map((item) => <span key={item}>{item}</span>)}</div> : <p className="empty">No common entry point detected.</p>}<h3>Database models</h3>{project.manifest.databaseModels?.length ? <div className="chips">{project.manifest.databaseModels.map((item) => <span key={item}>{item}</span>)}</div> : <p className="empty">No supported Prisma or Mongoose models detected.</p>}<h3>Environment requirements</h3>{project.manifest.environmentVariables.length ? <div className="chips">{project.manifest.environmentVariables.map((item) => <span key={item}>{item}</span>)}</div> : <p className="empty">No environment references detected.</p>}</div>
            <div className="result-block"><div className="issue-heading"><div><h3>Findings</h3><p>{project.manifest.findings.length} detected by static checks · suspicions require review</p></div><div className="issue-filters"><input aria-label="Search findings" placeholder="Search rule, file, evidence…" value={findingQuery} onChange={(event) => { setFindingQuery(event.target.value); setFindingPage(0); }} /><select aria-label="Filter findings by severity" value={findingSeverity} onChange={(event) => { setFindingSeverity(event.target.value as typeof findingSeverity); setFindingPage(0); }}><option value="all">All severities</option><option value="medium">Medium</option><option value="low">Low</option></select></div></div>{aiConfigured ? <label className="ai-consent"><input type="checkbox" checked={aiConsent} onChange={(event) => setAiConsent(event.target.checked)} /> Allow source context for AI investigation or repair. With Ollama, source stays on this computer; cloud providers receive redacted snippets only after you enable this and request an AI action.</label> : <p className="ai-unavailable">AI investigation and repair are unavailable until a provider and model are configured. Local static findings remain available.</p>}{pageFindings.length ? <ul className="findings">{pageFindings.map((finding) => <li key={finding.id}><span className={`severity ${finding.severity}`}>{finding.severity}</span><div className="finding-content"><strong>{finding.description}</strong><small><code>{finding.file}:{finding.line}</code> · {finding.rule}</small><p>{finding.evidence}</p><small>Review suggestion: {finding.suggestion}</small><button className="secondary ai-action" disabled={!aiConfigured || !aiConsent || aiBusy === finding.id} onClick={() => void askAi(finding.id)}>{aiBusy === finding.id ? "Investigating…" : `Investigate with ${aiProvider}`}</button><button className="secondary ai-action" disabled={!aiConfigured || !aiConsent || repairBusy === finding.id} onClick={() => void proposeRepair(finding.id)}>{repairBusy === finding.id ? "Generating…" : "Propose AI repair"}</button>{repairs.filter((repair) => repair.findingId === finding.id).map((repair) => <details className="repair-proposal" key={repair.id}><summary>{repair.file} · {repair.status.replace("_", " ")}</summary><p>{repair.explanation}</p><button className="secondary ai-action" onClick={() => void downloadRepairPatch(repair.id)}>Download patch</button><div className="repair-diff"><div><strong>Original</strong><pre>{repair.original}</pre></div><div><strong>Proposed</strong><pre>{repair.replacement}</pre></div></div>{repair.staticVerification && <p>{repair.staticVerification.detail}</p>}{repair.runtimeVerification && <div className="repair-runtime"><strong>Verification checks</strong>{repair.runtimeVerification.checks.map((check) => <small className="repair-test" key={check.id}>{check.id}: {check.status} · {check.detail}</small>)}</div>}{repair.testSuggestions.map((step, index) => <small className="repair-test" key={index}>Suggested test: {step}</small>)}{repair.status === "proposed" && <button className="secondary ai-action" disabled={repairBusy === repair.id} onClick={() => void acceptRepair(repair.id)}>{repairBusy === repair.id ? "Applying…" : "Apply to isolated copy"}</button>}{repair.status === "proposed" && <button className="project-delete" disabled={repairBusy === repair.id} onClick={() => void rejectRepairAction(repair.id)}>{repairBusy === repair.id ? "Rejecting…" : "Reject proposal"}</button>}{(repair.status === "applied_unverified" || repair.status === "verified" || repair.status === "verification_failed") && <button className="project-delete" disabled={repairBusy === repair.id} onClick={() => void rollbackRepairAction(repair.id)}>{repairBusy === repair.id ? "Restoring…" : "Roll back repair"}</button>}<small>Applying a proposal does not prove it fixes the runtime bug; the original archive remains unchanged.</small></details>)}{aiResults[finding.id] && <div className="ai-result"><strong>AI suggestion · unverified</strong><p>{aiResults[finding.id].rootCause}</p><small>Confidence: {aiResults[finding.id].confidence}. {aiResults[finding.id].reasoning}</small><h4>Suggested next steps</h4><ul>{aiResults[finding.id].fixPlan.map((step, index) => <li key={index}>{step}</li>)}</ul><h4>Suggested tests</h4><ul>{aiResults[finding.id].testSuggestions.map((step, index) => <li key={index}>{step}</li>)}</ul><small>CodeRevive has not applied or verified this suggestion.</small></div>}</div></li>)}</ul> : <p className="empty">{filteredFindings.length === 0 && project.manifest.findings.length ? "No findings match these filters." : "No supported static findings were confirmed."}</p>}{filteredFindings.length > findingPageSize && <div className="issue-pagination"><span>{findingPage * findingPageSize + 1}–{Math.min((findingPage + 1) * findingPageSize, filteredFindings.length)} of {filteredFindings.length}</span><button className="secondary" disabled={findingPage === 0} onClick={() => setFindingPage((page) => Math.max(0, page - 1))}>Previous</button><button className="secondary" disabled={findingPage + 1 >= findingPageCount} onClick={() => setFindingPage((page) => Math.min(findingPageCount - 1, page + 1))}>Next</button></div>}</div>
          </div>
          {project.manifest.compilerDiagnostics && <div className="result-block doctor-panel"><div className="section-heading"><div><h3>TypeScript compiler preflight</h3><p>{project.manifest.compilerDiagnostics.status === "completed" ? `Checked ${project.manifest.compilerDiagnostics.checkedFiles} TypeScript file(s) with the platform compiler; ${project.manifest.compilerDiagnostics.errors} diagnostic(s).` : project.manifest.compilerDiagnostics.skippedReason} This static check did not install dependencies or run project scripts.</p></div></div></div>}
          {project.manifest.doctor && <div className="result-block doctor-panel"><div className="section-heading"><div><h3>Environment doctor</h3><p>{project.manifest.doctor.summary.pass} checks passed · {project.manifest.doctor.summary.warning} warnings. These checks inspect files and configuration; they do not run project scripts.</p></div></div><ul className="doctor-checks">{project.manifest.doctor.checks.map((check) => <li key={check.id}><span className={`doctor-status ${check.status}`}>{check.status}</span><div><strong>{check.title}</strong><small>{check.detail}{check.evidence ? ` Evidence: ${check.evidence}` : ""}</small></div></li>)}</ul></div>}
          {project.manifest.architecture && <div className="result-block"><h3>Source dependency map</h3><p className="empty">Derived from relative import statements: {project.manifest.architecture.nodes.length} files and {project.manifest.architecture.edges.length} resolved imports.</p>{project.manifest.architecture.cycles?.length ? <><h4>Circular imports</h4>{project.manifest.architecture.cycles.map((cycle, index) => <p className="message error" key={index}>{cycle.join(" → ")}</p>)}</> : <p className="empty">No circular relative-import paths detected.</p>}{project.manifest.architecture.edges.slice(0, 12).map((edge) => <div className="architecture-edge" key={`${edge.from}-${edge.to}`}><code>{edge.from.replace("file:", "")}</code><span>imports →</span><code>{edge.to.replace("file:", "")}</code></div>)}</div>}
          {project.manifest.endpoints.length > 0 && <div className="result-block endpoints"><h3>Discovered endpoints</h3>{project.manifest.endpoints.map((endpoint) => <span key={`${endpoint.file}-${endpoint.line}`}><b>{endpoint.method}</b> {endpoint.path} <small>{endpoint.file}:{endpoint.line}</small></span>)}</div>}
        </section>}
        <section className="settings-card" id="security"><div><span className="eyebrow">SECURITY & PRIVACY</span><h2>Protected project analysis</h2><p>Projects are private to their account. Original archives stay unchanged, sensitive files are excluded from previews and AI context, and uploaded scripts execute only when the isolated gVisor worker is available. Cloud AI receives redacted source snippets only after explicit consent.</p></div></section>
        <footer><span>CodeRevive AI <b>v0.1.0</b></span><span>Find problems. Fix code. Build with confidence.</span><a href="#security">Security & privacy</a></footer>
      </section>
    </main>
  );
}

function AuthScreen({ onAuthenticated }: { onAuthenticated: (session: Session) => void }) {
  const resetToken = new URLSearchParams(window.location.search).get("reset") ?? "";
  const [mode, setMode] = useState<"login" | "register" | "reset-request" | "reset-confirm">(resetToken ? "reset-confirm" : "register");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const changeMode = (next: typeof mode) => { setMode(next); setError(undefined); setMessage(undefined); setPassword(""); };
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(undefined); setMessage(undefined); setBusy(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
      if (mode === "reset-request") {
        const response = await fetch(`${baseUrl}/api/auth/password-reset/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
        const payload = await response.json() as { message?: string; error?: string };
        if (!response.ok) throw new Error(payload.error ?? "Could not request a password reset.");
        setMessage(payload.message ?? "Check your email for a password-reset link."); return;
      }
      if (mode === "reset-confirm") {
        const response = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: resetToken, password }) });
        if (!response.ok) { const payload = await response.json() as { error?: string }; throw new Error(payload.error ?? "Could not reset the password."); }
        window.history.replaceState({}, "", window.location.pathname); changeMode("login"); setMessage("Password updated. Sign in with your new password."); return;
      }
      const response = await fetch(`${baseUrl}/api/auth/${mode === "login" ? "login" : "register"}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
      const payload = await response.json() as Session & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Unable to authenticate.");
      onAuthenticated(payload);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to authenticate."); }
    finally { setBusy(false); }
  };
  const title = mode === "register" ? "Start a secure review" : mode === "login" ? "Sign in to CodeRevive" : mode === "reset-request" ? "Reset your password" : "Choose a new password";
  return <main className="auth-shell"><section className="auth-copy"><div className="brand"><span className="brand-sigil">⌁</span><span>CodeRevive<em> AI</em></span></div><span className="eyebrow">AUTONOMOUS SOFTWARE QUALITY</span><h1>Find problems.<br /><i>Fix code.</i><br />Build with confidence.</h1><p>Evidence-driven software testing, debugging and repair—built to keep original source protected.</p></section><section className="auth-card"><span className="eyebrow">{mode === "register" ? "CREATE YOUR WORKSPACE" : mode.startsWith("reset") ? "ACCOUNT RECOVERY" : "WELCOME BACK"}</span><h2>{title}</h2><form onSubmit={submit}>{mode !== "reset-confirm" && <label>Email<input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" /></label>}{mode !== "reset-request" && <label>{mode === "reset-confirm" ? "New password" : "Password"}<input type="password" minLength={12} required value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} /><small>Minimum 12 characters</small></label>}{message && <p className="message">{message}</p>}{error && <p className="message error">{error}</p>}<button className="primary" disabled={busy}>{busy ? "Please wait…" : mode === "register" ? "Create workspace →" : mode === "login" ? "Sign in →" : mode === "reset-request" ? "Send reset link →" : "Update password →"}</button></form>{mode === "login" && <p className="switch-auth"><button onClick={() => changeMode("reset-request")}>Forgot password?</button></p>}<p className="switch-auth">{mode === "register" ? "Already have an account?" : mode === "login" ? "Need an account?" : "Return to sign in"} <button onClick={() => changeMode(mode === "register" ? "login" : mode === "login" ? "register" : "login")}>{mode === "register" ? "Sign in" : mode === "login" ? "Create one" : "Sign in"}</button></p></section></main>;
}
