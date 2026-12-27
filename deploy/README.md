# Running Twiggy Genie on Render

One Node service serves the React app, REST endpoints, SSE chat and MCP. Both modes run the same application, migrations and idempotent catalogue seed against a dedicated internal PostgreSQL database. The free service in Singapore uses a manual deploy from the main branch. Use synthetic details and keep secrets in Render settings.

## Choose a startup mode

| Start command | Browser access | Evaluator |
| --- | --- | --- |
| `node deploy/start.mjs --public-demo` | Public app with normal guest or account login | Fresh profiles through `POST /api/eval/token`, one bearer token per user |
| `node deploy/start.mjs` | Staging password before the app | Disabled, including after staging login |

The submitted demo uses the first command. The root Blueprint defaults to private staging for new deployments. Set the public demo command explicitly on the web service when publishing a review environment. The startup argument controls evaluator availability even if the Blueprint has a different default. Check the start command when syncing a Blueprint or rolling back. To restore private staging, set a strong staging key first, remove the flag, redeploy and verify that the staging form appears.

Both modes derive the browser and MCP origins from the exact HTTPS Render origin. The public mode skips only the outer staging gate. Private application APIs require a user, cookie writes require the correct origin, and MCP requires a bearer token. Rate limits and production checks stay enabled. The health endpoint tests database connectivity. AI quota and browser audio require separate checks.

Keep the Gemini API key and database URL server-side. Private mode also needs a random staging key of at least 32 characters. For optional GPT-Live, configure the OpenAI key and the documented voice flags in the service settings. Never put credentials in browser environment variables.

## Verification

Run these commands with Node 24 or later. The smoke tests create disposable loopback databases and cover both modes. The final command checks the deployed demo using a fresh evaluation profile.

```sh
npm ci --include=dev
npm run typecheck
npm run build
npm run verify:data
npm test
npm run test:web
node --test deploy/access.test.mjs
node --test deploy/smoke.test.mjs
node scripts/check-live.mjs
```

Free PostgreSQL instances have an expiration date. Arrange continued hosting before expiry if the demo must remain available. A web service rollback does not restore database contents.
