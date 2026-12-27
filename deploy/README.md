# Twiggy Genie private staging

Use the root Render Blueprint on the reviewed main branch. Select new resources only, confirm both free plans, and leave automatic synchronization and automatic deployments off. The single Node service serves the React build and the existing API together. The new PostgreSQL instance accepts internal connections only. Never point it at a development or production database. The staging entry runs the approved migrations and idempotent catalog seed on startup.

## Access and settings

Supply two secret settings during the initial sync. Use a unique, password-manager-generated 256-bit random value for STAGING_ACCESS_KEY and a server-side Gemini key for GEMINI_API_KEY. Never place either in a URL or Git. The dashboard's Environment page is the source of truth for these settings. Rotate the staging key and deploy to invalidate all staging sessions.

Open the service's canonical HTTPS address, sign in with the staging key, then use the normal app login or guest flow. The staging cookie lasts eight hours. Sign out of the app and then use /__staging to clear the separate staging cookie. Reopen a group link after signing in. Remote MCP clients need a staging cookie and their own bearer token. The public /healthz endpoint tests the database. It does not check AI quota or voice connectivity.

The staging entry derives the exact web and MCP origins from RENDER_EXTERNAL_URL, requires production safety settings and uses the normal provider checks. Evaluation token issuance and external weather lookups are disabled. AI usage can consume quota. Use synthetic customer information.

Voice defaults to the existing legacy configuration. To enable live voice, configure OPENAI_API_KEY through the dashboard and set VOICE_PROVIDER=openai_live and OPENAI_LIVE_ENABLED=true, then deploy. Verify microphone permission, WebRTC negotiation, sideband, audio output and a test conversation on a real device. Revert to legacy and false to disable. Never put API credentials in a Vite variable.

## Verification and maintenance

Run npm ci --include=dev, npm run typecheck, npm run build, npm run verify:data, npm test, npm run test:web, node --test deploy/access.test.mjs and node --test deploy/smoke.test.mjs. The smoke test uses throwaway local PostgreSQL and simulated AI. Historical evaluation outputs referenced by the original README are intentionally excluded from Git.

After an approved change, inspect the Blueprint plan, apply only intended changes and confirm the live commit. Verify the sign-in page, anonymous API refusal, health, login and a guest session. Check logs without copying request bodies, tokens or raw user data. Keep deploy/start.mjs aligned with the approved local entry when startup dependencies change.

Free services share workspace usage limits. Free PostgreSQL expires 30 days after creation. Keep this database disposable. Replacing or rolling back the web service does not restore database contents.
