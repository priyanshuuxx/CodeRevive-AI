# CodeRevive AI

CodeRevive supports account-scoped ZIP, public GitHub URL and authorized private GitHub imports; safe archive extraction; static inventory/findings; a configuration doctor; import maps; and Markdown, JSON and CSV reports. Public imports are pinned to a resolved commit. Arbitrary uploaded project code is never executed by the API.

## Local setup

1. Install Node.js 24+, Docker Desktop, and npm.
2. Copy `.env.example` to `.env` and set strong random values for `JWT_SECRET`, `POSTGRES_PASSWORD`, and `REDIS_PASSWORD`. Keep `.env` private; it is ignored by Git.
3. Install dependencies with `npm ci`.
4. Start local data services with `docker compose up -d postgres redis`.
5. Start the API with `npm run server`.
6. Start the web app in another terminal with `npm run dev -- --host 0.0.0.0 --port 5174` and open `http://localhost:5174`.

To start the local API, frontend, PostgreSQL, and Redis using Compose, run `docker compose up --build`. Compose keeps uploaded project data in a local named volume. This is a development setup, not a production deployment.

To run asynchronous static rescans while using the npm dev servers, start `npm run worker` in a third terminal. The worker only reads source files for static analysis; it refuses dynamic execution.

## Verification

```sh
npm test
npm run check:server
npm run build
```

## GitHub OAuth

Create an OAuth App with a homepage matching the local app and an authorization callback URL equal to `GITHUB_CALLBACK_URL`. Local GitHub OAuth needs a public HTTPS callback tunnel; only the callback relay should be exposed. Never commit client secrets or paste them into chat. Rotate credentials that have been exposed.

## Security boundary

Static analysis reads supported source and configuration files. Build scripts, tests, package lifecycle scripts, and imported applications do not run. Dynamic scans return a blocked status unless a separately operated hardened worker is configured with HTTPS and attestation. Docker alone is not treated as an adequate sandbox for hostile source.

AI investigation supports free local Ollama or optional Gemini. For local processing, install Ollama, pull a code model (for example `qwen2.5-coder:7b`), then set `AI_PROVIDER=ollama`, `AI_MODEL=qwen2.5-coder:7b`, and `AI_BASE_URL=http://127.0.0.1:11434`. Ollama URLs are restricted to loopback so source is not silently sent to a remote host. For Gemini, set `AI_PROVIDER=gemini`, `AI_MODEL`, and `AI_API_KEY`. Sign in, enable the per-investigation source consent, and request an investigation. The server retrieves relevant source snippets, skips environment files, redacts common credential patterns, and bounds the context. AI output is an unverified suggestion and is never applied automatically.

## Current limitations

The development implementation includes review-gated repair proposals, isolated working-copy apply/rollback, static syntax checks, patch and repaired-project ZIP exports. Local Ollama investigation and repair proposal generation are configured and smoke-verified; these remain suggestions and require review plus static verification. Runtime build/test/browser/API/load execution remains blocked until a separately operated hardened worker is configured. Playwright, axe, Lighthouse, k6, Semgrep, imported-project dependency scanning, pgvector, PDF reports, and production deployment are not wired. Prisma 7 with the PostgreSQL driver adapter stores project summaries/manifests and checks project ownership; user credentials, reset tokens, and revoked-session lists remain in the local account JSON store. `/api/projects/:id/readiness` reports unavailable checks as not run rather than implying success. See `DEVELOPMENT_STATUS.md` for the current checklist.

## Local production build and semantic search

Run `npm run prisma:generate`, `npm run build:production`, then `npm start`. The compiled API serves the built frontend on port 3001. For the existing development workflow, keep the frontend on port 5174.

Run `docker compose up -d vectors` and `ollama pull nomic-embed-text`. Configure `VECTOR_DATABASE_URL` and `EMBEDDING_MODEL` using `.env.example`. AI investigation indexes up to 300 redacted chunks locally and uses pgvector cosine search. If the embedding service is unavailable it explicitly falls back to keyword retrieval. Source sharing still requires consent. PDF export is available in project results.
