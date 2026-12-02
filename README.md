# CodeRevive AI

CodeRevive AI inspects uploaded source archives and GitHub repositories, records evidence-backed findings, and lets a user review proposed repairs before applying them to a separate working copy. It helps locate missing imports, parser errors, risky calls and configuration gaps. Static findings do not prove the application works or is secure.

## Implemented features

- Account registration, login, profile updates, password reset, logout and account deletion. PostgreSQL/Prisma stores accounts and project metadata when configured; local development can use file storage.
- ZIP and GitHub repository intake with path validation, archive size and source-file limits, generated-folder filtering and safe skipping of symbolic links. The original archive is preserved separately from the working copy.
- TypeScript compiler diagnostics, missing relative imports, import graph and cycle detection, configuration checks, source inventory and bounded security heuristics.
- Dashboard with project files, findings, a rule-based health score, readiness caveats and beginner/developer views. Exports include Markdown, PDF, JSON, CSV, original archive, patches and eligible repaired archives.
- Optional Gemini or local Ollama investigation and repair suggestions. Each request needs explicit consent; source context is bounded and redacted. Optional pgvector retrieval falls back to keyword context when unavailable.
- Review-gated repair proposals, working-copy apply, syntax checks, rollback and isolated build/test verification when a configured hardened gVisor worker is available. Uploaded code is not executed by the API process.

## Architecture

`React/Vite UI → Express API → archive/repository intake → static analyzer → project manifest → dashboard/report`

`finding → consent → relevant source retrieval → AI suggestion → review → working-copy repair → isolated verification`

The API is in `server/index.ts`. The analyzer is in `server/lib/analyze.ts`; safe extraction is in `server/lib/extract.ts`. Prisma persistence is in `server/lib/database.ts`, AI providers in `server/lib/ai.ts`, semantic retrieval in `server/lib/semantic.ts`, and repair handling in `server/lib/repair.ts`. Redis/BullMQ supports queued static rescans. The UI is in `src/App.tsx`. Tests are in `tests/`.

## Local setup

Use Node.js 24+ and npm. Docker Desktop is needed for PostgreSQL, Redis and pgvector. Copy `.env.example` to `.env` and supply your own secret values; `.env` is ignored by Git. Do not put a provider key in any `VITE_` variable.

```sh
npm ci
docker compose up -d postgres redis vectors
npm run prisma:generate
npm run server
```

In another terminal, run `npm run dev -- --host 127.0.0.1 --port 5174` and open `http://localhost:5174`. For queued static rescans, run `npm run worker` in a third terminal. The API listens on port 3001. If PostgreSQL is unavailable in local development, the API uses file storage; queued rescans require Redis. Production startup requires its configured database.

Configure `AI_PROVIDER=gemini`, a supported `AI_MODEL`, and `AI_API_KEY` for Gemini, or configure `AI_PROVIDER=ollama` with a locally installed model and `AI_BASE_URL`. Semantic retrieval additionally needs `VECTOR_DATABASE_URL`, `EMBEDDING_MODEL`, and a local embedding service. GitHub OAuth requires `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and an exact `GITHUB_CALLBACK_URL` matching the OAuth App settings.

## API overview

The API includes `GET /api/health`, `/api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/projects`, `/api/projects/intake/archive`, `/api/projects/intake/repository`, `/api/projects/:projectId/scans`, and finding investigation/repair routes. Project routes require a bearer token and check ownership. `server/index.ts` defines the request bodies, response codes and additional routes.

## Verification

```sh
npm test
npm run check:server
npm run build:production
```

`npm run verify:rag` and `npm run verify:worker` are optional live checks and require their local services. Tests use safe fixtures; they do not prove that arbitrary uploaded software will execute correctly. No screenshots are bundled in the repository.

## Boundaries and planned work

Dynamic checks require a separately configured hardened Linux worker. Browser, accessibility, load, dependency and dedicated security scanners are not integrated end to end. AI output requires human review and may be wrong. The health score is a rule-based static summary, not a deployment certification. Production hosting and durable storage for uploaded artifacts require separate infrastructure. No AWS runtime service is provisioned by this repository.

The included DejaVu font retains its license in `server/assets/DejaVu-LICENSE.txt`.
