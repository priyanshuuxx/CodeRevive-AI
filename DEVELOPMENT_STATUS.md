# CodeRevive AI development status

Current strict phase audit is in `MASTER_PROMPT_AUDIT.md`. The entries below include historical verification and superseded infrastructure states. Use the audit for current completion counts.

This is the working feature ledger for the ProjectDoctor AI master prompt. A checkbox is marked complete only when the workflow is implemented and verified. Dynamic analysis is intentionally disabled until the configured worker is a separately operated hardened sandbox.

## Implemented in this workspace

- [x] React/Vite interface, Express API, account registration/login, bcrypt password storage, expiring JWTs, reset-token flow, and protected project reads.
- [x] ZIP upload with size limits, traversal and symlink rejection, entry/expanded-size caps, isolated per-project original and working copies.
- [x] Read-only GitHub OAuth, repository and branch selection, archive import, and static analysis.
- [x] Read-only GitHub API smoke check confirmed repository listing through the connected account (aggregate count only; no repository names logged).
- [x] Static JavaScript/TypeScript project inventory, compiler-backed TypeScript/JavaScript parser diagnostics, package scripts/dependencies, route hints, environment references, TODO/FIXME, empty-function and redacted secret-pattern findings, and relative import graph.
- [x] Ownership-checked read-only project file explorer with traversal protection and exclusions for secrets, private keys, generated/dependency directories, binary content, and oversized files.
- [x] Relative dependency graph includes side-effect imports and reports actual circular paths when found.
- [x] Static security review patterns flag dynamic evaluation, HTML injection sinks, and shell execution with medium confidence and redacted evidence; these are prompts for review, not verified vulnerabilities.
- [x] Project manifest reports detected package managers, common frontend/backend entry points, PostgreSQL/MongoDB technology hints, and Prisma/Mongoose model names when present.
- [x] AI investigation and repair adapters for Gemini and loopback-only Ollama, with structured output, bounded timeouts, untrusted-code instruction boundary, explicit per-request consent, relevant keyword retrieval, and common credential redaction. Ollama 0.40.19 and `qwen2.5-coder:7b` are installed locally; synthetic live investigation and repair proposal calls both succeeded.
- [x] Configuration doctor checks for manifests, lockfiles, scripts, Node engine declarations, environment templates, TypeScript config, and common build/deployment config.
- [x] Account-scoped project history, open and delete operations, Markdown report, original archive export, and CSV findings export.
- [x] Public GitHub imports accept HTTPS repository URLs, resolve and record a commit SHA, download from fixed GitHub hosts, enforce a bounded archive size, and use safe extraction/static analysis.
- [x] JSON engineering report export includes actual project manifest data and explicit static-only limitations.
- [x] Review-gated repair flow stores proposals, applies approved replacements only to the working copy, rejects stale files, checks for new parser errors, supports rollback, exports unified patches and secret-filtered repaired ZIPs, and records unverified status.
- [x] Account deletion verifies the password, removes stored projects and GitHub token, and revokes existing bearer sessions.
- [x] Profile email changes require current-password confirmation and issue a new login token.
- [x] Normal logout now invalidates the current bearer token; live API smoke returned 204 and the signed-out token was rejected with 401.
- [x] Explicit static-only readiness status; no fabricated build, test, browser, security, performance, or runtime repair verification results.
- [x] Local unit tests cover configuration checks, compiler parser diagnostics, side-effect and broken imports, circular imports, risky code sinks, maintenance markers, credential redaction, profile updates, account-token revocation, logout-token revocation, public GitHub URL/branch validation, manifest details, and repair apply/check/patch/export/rollback (14 passing).
- [x] Local end-to-end smoke: temporary account and broken ZIP were created and removed; registration, upload, compiler and broken-import evidence, queued static rescan, JSON report, repair approval path, static verification status, patch export, repaired ZIP, secret-file exclusion, rollback, original-archive preservation, unavailable-AI response, dynamic execution block, Prisma ownership checks, and cleanup passed.
- [x] Docker Compose development services and a hardened-worker gate that refuses dynamic scans when no worker is configured.

## Partially implemented

- [x] Authentication: registration/login, password hashing, expiring JWTs, password-reset tokens, profile email update, logout, account deletion, and token revocation exist. PostgreSQL persists production account and revocation records; the local JSON fallback remains for tests and database-free development. Email delivery is console-only unless SMTP is configured.
- [ ] Project manifest: common package-based projects are inspected. AST parsing, full framework adapters, database schema/query analysis, file explorer, and robust language coverage remain.
- [ ] GitHub: OAuth repository import plus public URL import with commit pinning are available. Explicit resync and token revocation UX remain.
- [x] Queue: a separate BullMQ worker reruns only the platform's static analyzer. Queue status and actual job stages/results are available to the UI; arbitrary imported code is never executed by this worker.
- [ ] Reporting: Markdown, JSON, CSV, repair-state reporting, repaired-project ZIP, and unified patch exports are implemented; PDF remains.
- [ ] Architecture: static relative import edges are shown; route/controller/model graph, circular/unused analysis, and interactive graph controls remain.
- [ ] Security: ZIP extraction and failure cleanup, basic secret-pattern checks, auth-endpoint rate limits, security response headers, project ownership checks, Docker build-context exclusions, and a clean platform dependency audit exist; Semgrep/Gitleaks on imported projects, comprehensive SSRF defenses, and audit logs remain.
- [x] Database: Prisma 7.10.1 with the PostgreSQL driver adapter now persists project summaries/manifests and enforces DB ownership checks by mapping the existing `coderevive_projects` table. Existing project rows are preserved. User credentials, reset tokens, and revoked-session lists still use the local account JSON store; remaining lifecycle models and pgvector are not wired.
- [x] CI workflow added for dependency install, unit tests, server type check, and production frontend build; hosted GitHub execution has not yet been observed.

## Blocked by infrastructure or credentials

- [ ] Build/test/runtime/browser/API execution of imported untrusted code: requires a real gVisor, microVM, or disposable worker service with validated attestation and resource/network controls. The app intentionally blocks execution without it.
- [ ] AI/repair: Gemini and local Ollama adapters, consent, review, isolated apply, rollback, static parser check, before/after view, patch and repaired ZIP export are implemented. Local AI is configured and live-verified on this machine. Full build/test/regression of repaired imports, test generation, and pgvector/RAG remain.
- [ ] pgvector and full production database lifecycle: code embeddings/vector search are not wired; credential/session persistence remains file-based, and remaining lifecycle tables are not integrated.
- [ ] Playwright, axe, Lighthouse, k6, Semgrep, npm audit and secret scanning: tools and isolated targets are not wired into scan jobs.
- [ ] AWS deployment/resources: intentionally not created; master prompt forbids paid resources or deployment without approval.

## Last local verification

- `npm run check:server` (pass)
- `npm run build` (pass)
- `npm test` (14 passing)
- `docker compose config --quiet`
- End-to-end local smoke with a deliberately faulty temporary ZIP: repair approval/rollback, patch and repaired archive exports, original archive preservation, and cleanup passed
- Prisma schema validation and client generation
- Live Prisma PostgreSQL round-trip: connect, temporary project save/read, owner check, and row cleanup passed.
- `npm audit` returned zero advisories after updating Prisma and its Effect dependency
- Latest `npm audit` attempt could not reach the npm registry; the prior clean audit is not a current network verification.
- `/api/health`: PostgreSQL and Redis healthy; execution reports static-only
- Frontend `http://localhost:5174/` returned HTTP 200 and the sign-in screen was visually checked; `/api/health` reports PostgreSQL and Redis healthy and static-only execution. API and static worker are running locally with current `.env` values.

At last check `/api/health` reported PostgreSQL healthy, Redis healthy, and execution static-only. The development API and static worker were started locally. TypeScript is pinned to 5.9.3 because the installed TypeScript 7 package exposes a different, unstable compiler API.

These checks verify this platform's code, not arbitrary imported project execution. Re-run them after subsequent changes.

## Latest continuation

- PDF engineering report endpoint and UI download implemented; generated PDF rendered and visually inspected.
- Local pgvector service plus Ollama embeddings implemented and verified with a temporary synthetic project. Indexing excludes secrets and symlinks; retrieval is scoped by owner/project and refreshed by source hash. Deletion removes vector data.
- Compiled backend build and local production frontend serving added. Production app started on port 3002; health reports healthy database/queue and frontend HTTP 200.
- 16 unit tests pass, including PDF pagination and index secret exclusion.
- Lima Linux VM created with no host mounts or agent forwarding. Provisioning failed on an Ubuntu package-mirror hash mismatch; installation is being retried. Execution adapter and browser/security/performance integration remain unfinished and disabled.
- No external deployment performed.

Continuation: compiled production API now serves port 3001; existing Vite UI at 5174 returns HTTP 200. Live registration, AI readiness and temporary-account cleanup passed through compiled API. Linux VM is running; HTTPS package retry passed repository refresh and is installing Docker prerequisites. gVisor is not yet verified and execution remains disabled.

Worker provisioning update: Docker and gVisor runsc 20261123.2 are now installed in the dedicated Lima VM. The harmless sandbox verification could not pull Alpine from Docker Hub: two attempts failed with TLS handshake timeouts. The runtime is installed but remains unverified; dynamic execution is still disabled, and the app execution adapter/scanner jobs remain unfinished.
