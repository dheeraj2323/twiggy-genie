# Twiggy Genie

[Try Twiggy Genie](https://twiggy-genie-staging-yy8t.onrender.com/) · [Remote MCP endpoint](https://twiggy-genie-staging-yy8t.onrender.com/mcp) · [Architecture](ARCHITECTURE.md) · [Evaluation](#live-evaluation)

Twiggy Genie lets you search 120 restaurants and 3,000 dishes across six Indian cities, edit a cart and track a simulated delivery. The web assistant and external MCP clients use the same eight tools. The backend enforces diet and allergy rules and verifies checkout against a fresh cart preview.

## Try the live demo

1. Open the [web app](https://twiggy-genie-staging-yy8t.onrender.com/). Select **Try as guest** or **Create account**, choose your profile and use **Start ordering** for guest access. Use synthetic details. The free host can take a moment to wake up.
2. Open Genie and ask “Show me biryani under ₹400.” Availability follows restaurant hours in India. Inspect the tool results and the cart before asking “Preview my order.” Say “Yes” only if the order is correct. Orders over ₹2,000 need a second acknowledgement.
3. Ask “Where is my order?” to see the simulated status. No payments or real deliveries occur.

For hands-free ordering in English, start **Voice Assistant**, allow microphone access and wait for **Listening** between turns. When Genie reads numbered options, say “Add option one to my cart.” Confirm the preview as above. While the order is eligible, say “Cancel my order,” listen to the full order, then say “Confirm cancellation” for a single order. If Genie lists several orders, include the number it read. The demo uses Gemini transcription and browser speech synthesis. The separate GPT-Live integration is optional.

### Test logins

- **Guest access** — Select **Try as guest**, Bengaluru and Vegetarian, then **Start ordering**. No password is needed. Try “Show me dosa under ₹400” and open the tool trace.
- **Account access** — Select **Create account** and use a unique test email and a new password of at least eight characters. Log out, then use **Log in** with those same details to check the saved profile. Each reviewer can use a separate account.
- **External assistants** — [Request a fresh evaluation token](#obtaining-a-bearer-token) for each test profile. The browser guest cookie and the MCP bearer token serve different clients. Keep credentials out of screenshots and logs.

### Test the remote MCP service

The public deployment accepts a fresh [evaluation profile](#obtaining-a-bearer-token) without a staging password. Clients use Streamable HTTP with a per-user bearer token. A browser navigation to `/mcp` is a GET and returns HTTP 405 by design.

After installing dependencies, run `node scripts/check-live.mjs` to connect to the deployed site with the official MCP client. The script creates an isolated evaluator profile, validates all eight tool schemas, searches the catalogue and checks the menu and empty cart. It never prints the token or places an order.

## Feature status

| Area | What a reviewer can check |
| --- | --- |
| M1 · Identity | Guest access, registration, sign-in, profile settings and separate carts and orders per user. |
| M2 · Commerce | Menu search, prices, ETA, availability and a simulated order lifecycle. No payment or delivery is initiated. |
| M3 · MCP | Eight typed tools over Streamable HTTP. The [live check](scripts/check-live.mjs) uses an official SDK client and stops before adding food. Disposable integration tests also cover placement, tracking and cancellation. |
| M4 · Genie | Streaming text chat, visible tool calls, cart edits, clarification, order previews and explicit confirmation. Model-backed requests depend on provider availability. |
| M5 · Guardrails | The server checks diet, allergies, hard limits, opening hours and confirmation validity. A profile budget is a preference. An explicit cart limit is binding. Totals above ₹2,000 need another acknowledgement. |
| M6 · Evaluation | The [runner](eval/run.ts) covers 40 supplied intents and 5 extra cases. [Historical runs](#historical-evaluation-results) include provider errors. A full live evaluation of the current release is outstanding. |
| Preferences and tracking | Saved profile settings and order history are available. Active orders refresh every 10 seconds. Chat streams tool events and replies. Automatic inference of a customer's usual meal and server-pushed delivery updates are outside the current demo. |
| Additional features | Group links, time-based suggestions, voice input and spoken replies are implemented. The public site uses Gemini transcription with browser speech synthesis. GPT-Live and external weather lookups are disabled on the demo. |

## AI usage log

| Tool | Work assisted | How the result was checked |
| --- | --- | --- |
| Antigravity | Implemented and iterated on checkout confirmation, dietary restrictions, logging and order-reference handling. | Regression tests cover ambiguous confirmations, allergy declarations, sensitive log fields and multiple orders. |
| OpenAI Codex | Reviewed implementation changes, reproduced failures, wrote fixes and tests, updated deployment and documentation, and checked the public app. | Ran the application and deployment suites, checked browser flows with synthetic speech and used the official MCP client against the live service. |
| Gemini | At runtime, transcribes speech and helps interpret requests and propose tool calls. | The backend validates tool arguments, prices and order evidence. Only the checkout code can commit a Genie order after confirmation. |

One example of a correction is the two-order case. When a user changes “Track B” to “Sorry, I meant to track C,” the earlier target must be discarded. The order-reference tests exercise corrections and ensure that a tracking question cannot trigger a cancellation.

## Architecture

- **Commerce API (`apps/server`):** Fastify + PostgreSQL backend serving restaurant/dish discovery, menus, per-user carts, order preview/placement/tracking/cancellation, an order-lifecycle simulator, **Diet Mode & saved diet profiles**, **Genie Rewards & coupon checkout**, **Group Ordering via shareable links**, and **Weather/Time contextual food suggestions**. Seeded from `data/twiggy_genie_v1/` (120 restaurants across 6 Indian cities, 3,000 dishes) using stable IDs (`R001`–`R120`, `D0001`–`D3000`).
- **Remote MCP Server (`POST /mcp`):** Stateless Streamable HTTP MCP endpoint authenticated with per-user Bearer tokens, Zod-validated input/output schemas, and structured JSON errors (all 8 required MCP tool contracts preserved unchanged).
- **Genie Ordering Agent (`apps/server/src/agent/`):** Multi-turn assistant with **automatic AI provider/model failover and circuit breaker**, calling the same eight MCP tools in-process, enforcing user-stated price/ETA/allergen limits in code, checking every drafted reply against tool results before sending, and withholding `place_order` from the model so orders are placed only in code after an explicit `"yes"` to a fresh preview (and a second `"yes"` above ₹2,000).
- **Web App (`apps/web`):** Light-theme React + Vite platform with Explore Manually (including compact weather/time right-now suggestions), Floating Genie mini-chat, Full Genie conversation page, **ChatGPT-style one-shot composer dictation**, **hands-free continuous Talk to Genie voice assistant**, **Group Orders**, Diet Profiles, Rewards, interactive cart, and order tracking.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for detailed architecture, security, and state-machine documentation.

## Prerequisites & Installation

Requires **Node.js 24 or later**. Docker is not required (an embedded PostgreSQL instance is bundled for local development and tests).

```sh
npm install
npm run setup      # creates .env from .env.example with a random PG_PASSWORD
```

Open `.env` and add your LLM API key (never commit `.env` or share API keys):
- For Gemini (default): set `GEMINI_API_KEY` (and optionally `GEMINI_MODEL` and `LLM_MAX_RPM`).
- For Anthropic: set `LLM_PROVIDER=anthropic`, `ANTHROPIC_API_KEY`, and `ANTHROPIC_MODEL`.

## Configuration (`.env`)

Copy the placeholders from [`.env.example`](.env.example) with `npm run setup`. Keep real credentials in your local `.env` file or the hosting provider’s secret settings.

| Variable | Default | Purpose |
|---|---|---|
| `PG_PORT` | `5434` | Port for embedded PostgreSQL (ignored when `DATABASE_URL` is set) |
| `PG_PASSWORD` | *(generated by `npm run setup`)* | Password for embedded PostgreSQL |
| `DATABASE_URL` | *(empty)* | Optional external/native PostgreSQL connection string |
| `PORT` / `HOST` | `4001` / `127.0.0.1` | API and MCP server listen address |
| `WEB_ORIGIN` | `http://localhost:3001` | Allowed frontend origin (CSRF check for cookie sessions) |
| `MCP_ALLOWED_ORIGINS` | Defaults to `WEB_ORIGIN` | Comma-separated list of exact, trusted HTTP(S) origins for remote MCP only |
| `HOURS_MODE` | `strict` | `strict` enforces IST opening hours; `flag_only` allows with warning (no other rules relaxed) |
| `EVAL_TOKEN_ENABLED` | `true` | Enables `POST /api/eval/token` |
| `SIM_SPEED` | `1` | Order status simulator speed multiplier (`1` = real time, `10` = 10× faster) |
| `LLM_PROVIDER` | `gemini` | `gemini` or `anthropic` |
| `GEMINI_API_KEY` | *(empty)* | Google AI API key (keep secret) |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Gemini model ID (e.g. `gemini-3.5-flash-lite`, `gemini-3.8-flash`) |
| `LLM_MAX_RPM` | *(empty)* | Optional per-process request pacing cap (e.g. `9.5` for free-tier RPM limits) |
| `ANTHROPIC_API_KEY` | *(empty)* | Anthropic API key (keep secret) |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-6` | Anthropic model ID |
| `AI_FAILOVER_ENABLED` | `true` | Enables automatic provider/model failover on retryable 429/503/quota errors |
| `AI_PROVIDER_COOLDOWN_MS` | `900000` | Default circuit-breaker cooldown (15 min) when provider gives no `Retry-After` |
| `AI_FALLBACK_1..4_PROVIDER` / `_MODEL` | *(empty)* | Ordered fallback targets (`gemini`/`google` or `anthropic`/`claude`) |
| `GROUP_ORDERS_ENABLED` | `true` | Enables/disables Group Ordering REST endpoints |
| `WEATHER_ENABLED` | `true` | Enables/disables server-side weather lookup (`false` falls back to time-only suggestions) |
| `WEATHER_PROVIDER` | `open-meteo` | `open-meteo` (non-commercial, CC BY 4.0 attribution) or `disabled` |
| `WEATHER_CACHE_TTL_MS` | `900000` | Per-city weather cache TTL (15 minutes) |
| `WEATHER_TIMEOUT_MS` | `3000` | Upstream weather fetch timeout (ms) before stale/time-only fallback |
| `VOICE_PROVIDER` | `legacy` | Continuous voice engine selector: `legacy` (rollback default) or `openai_live` (OpenAI GPT-Live 1.2) |
| `OPENAI_API_KEY` | *(empty)* | Server-side OpenAI API key for GPT-Live 1.2 (never exposed to browser) |
| `OPENAI_LIVE_ENABLED` | `false` | Enables `/api/voice/live/session` and sideband delegation (startup requires `OPENAI_API_KEY` when `true`) |
| `OPENAI_LIVE_MODEL` | `gpt-live-1.2` | OpenAI GPT-Live model ID |
| `OPENAI_LIVE_ACKNOWLEDGEMENT_DELAY_MS` | `800` | Client delegation acknowledgement delay (`0..800` ms) |
| `OPENAI_LIVE_MAX_SESSION_MINUTES` | `55` | Maximum Live session lifetime (`1..60` min; stays safely below OpenAI's 60 min cap) |
| `VOICE_IDLE_TIMEOUT_MS` | `20000` | Post-response inactivity timeout before automatically closing the voice session |

## Unified Text & OpenAI GPT-Live 1.2 Voice Architecture

- **Single Genie Agent (`ConversationGateway`):** All text chat turns (`web_text`), composer dictation submissions (`composer_dictation`), and OpenAI GPT-Live voice delegations (`live_voice`) execute through `apps/server/src/agent/conversationGateway.ts` and `genieService`. Both modalities share the exact same conversation ID, user profile, Diet Mode, Weather/Time context, Gemini/Anthropic failover chain, eight MCP tool contracts, grounding/claims checks, and code-gated `place_order`.
- **OpenAI GPT-Live 1.2 Realtime Transport (feature-flagged):**
  - Browser captures microphone audio (`echoCancellation`, `noiseSuppression`, `autoGainControl`) and negotiates WebRTC SDP exclusively through the authenticated backend endpoint `POST /api/voice/live/session` (calling `POST https://api.openai.com/v1/live/sessions` with `model: "gpt-live-1.2"` and `delegation: { type: "client", acknowledgement_delay_ms: 800 }`).
  - Backend attaches a server-side sideband WebSocket (`wss://api.openai.com/v1/live/sessions/{session_id}/attach`) authenticated with `OPENAI_API_KEY`, buffers `session.input_transcript.delta` chunks, sends quiet `session.thinking.append` progress on `session.delegation.created`, executes verified turns through `ConversationGateway`, and returns concise verified summaries via `session.commentary.append`.
  - Authenticated clients subscribe to `GET /api/conversations/:id/events` (SSE) so voice-delegated turns, tool badges, restaurant/dish cards, order previews, and placed orders render live in both Full Genie and Floating Genie without duplicates.
- **Voice/Text Isolation & Rollback:**
  - Typed text turns never trigger browser `speechSynthesis` or GPT-Live spoken commentary (active Live sessions receive only quiet factual `session.thinking.append` context).
  - Browser `speechSynthesis` is strictly disabled when `VOICE_PROVIDER=openai_live`.
  - ChatGPT-style one-shot composer dictation remains independent and blocks mic overlap while any continuous voice session is active.
  - Set `VOICE_PROVIDER=legacy` and `OPENAI_LIVE_ENABLED=false` (the safe default) to keep the existing legacy voice pipeline active; legacy and GPT-Live engines never run concurrently.
- **Cost Separation:** OpenAI GPT-Live handles realtime speech I/O and turn detection when enabled (`OPENAI_API_KEY`), while Gemini/Anthropic handles task reasoning and MCP tool orchestration (`GEMINI_API_KEY` / `ANTHROPIC_API_KEY`).

## Bonus Features

### Group Ordering via Shareable Link
- Start a group order from any open restaurant's **Menu** (`Start Group Order`) or open the **Group Order** tab to join via an invite link (`/group/<token>`).
- Invite tokens use high-entropy cryptographic randomness and are stored hashed (`SHA-256`) in PostgreSQL; unauthenticated visitors are prompted to sign in before joining, and hosts can rotate/revoke invites while `OPEN`.
- Each participant's own hard **diet, allergen, and personal budget** restrictions are enforced independently on every item addition/update and revalidated at preview, without exposing private dietary/allergy profiles to other members.
- Enforces transactional state transitions `OPEN → LOCKED → PREVIEWED → PLACED` (+ `CANCELLED` / `EXPIRED`), binds checkout to exact group revision & item hash via the existing `confirmations` table, preserves the host's personal cart untouched, and creates a canonical `orders` record owned by the host.
- **Honest limitations:** No payment gateway or split billing is implemented; order tracking updates are time-simulated rather than live courier GPS.

### Weather & Time-Based Food Suggestions
- Server-side `Asia/Kolkata` (IST) daypart engine (`breakfast`, `lunch`, `evening_snacks`, `dinner`, `late_night`) paired with the **Open-Meteo** public forecast API mapped strictly to the six canonical dataset cities (no browser GPS permission requested).
- Cached per city for 15 minutes with a 3-second timeout, bounded stale-cache reuse, and clean fallback to time-only suggestions when unavailable or disabled.
- Weather and time act strictly as ranking signals **after** all hard diet, allergen, city, IST opening-hours (including overnight `18:00-02:00`), budget, and ETA rules are enforced.
- Displays `"Weather data by Open-Meteo"` (CC BY 4.0) wherever weather data is shown. Free public Open-Meteo is for non-commercial use only; configure a licensed provider or set `WEATHER_ENABLED=false` for commercial deployments.

### If embedded PostgreSQL does not work

Verify embedded PostgreSQL with:

```sh
npm run verify:pg
```

If that fails on your system, install PostgreSQL natively and create the role and database:

```sql
create role twiggy login password 'choose-one';
create database twiggy_genie_claude owner twiggy;
```

Run PostgreSQL on port `5434` and set `DATABASE_URL=postgres://twiggy:choose-one@127.0.0.1:5434/twiggy_genie_claude` in `.env`. Migrations (`apps/server/migrations/`) and catalogue seeding run automatically when the server starts.

## Startup

### Development

```sh
npm run dev        # starts PostgreSQL (5434), API + MCP (4001), and web app (3001)
```

Open `http://localhost:3001`. Press `Ctrl+C` to stop all processes cleanly. Embedded database files persist in `.pgdata/`.

### Production Build & Server

```sh
npm run build      # builds apps/web into apps/web/dist
npm start          # starts apps/server/src/main.ts (requires running PostgreSQL via DATABASE_URL or PG_PORT/PG_PASSWORD)
```

## MCP Server & Authentication

- **Live endpoint** — `POST https://twiggy-genie-staging-yy8t.onrender.com/mcp` (stateless Streamable HTTP with JSON responses)
- **Local endpoint** — `POST http://localhost:4001/mcp`
- **Authentication:** `Authorization: Bearer <token>` on every request
- **Origin policy** — Native clients may omit the `Origin` header. If supplied, it must match one trusted origin exactly. A disallowed, empty, repeated or `null` value returns HTTP 403 before authentication or tool execution. Every POST still needs a bearer token.

By default, the MCP endpoint accepts the configured `WEB_ORIGIN` when it is a valid HTTP(S) origin. Set `MCP_ALLOWED_ORIGINS` to replace that default. Include the web app explicitly if it also needs access. Use browser-serialized origins with a scheme, lowercase host and any non-default port. Wildcards, credentials, paths, trailing slashes, empty entries and explicit default ports are rejected. For example, a deployment with two browser clients could use this setting.

```dotenv
MCP_ALLOWED_ORIGINS=https://app.example.com,https://console.example.com:8443
```

This setting affects only `/mcp`. Cookie-session checks still use `WEB_ORIGIN`. It does not enable cross-origin resource sharing (CORS).

### Obtaining a Bearer Token

1. **Evaluator token** (creates a fresh user/profile scoped to the given constraints):
   ```sh
   curl -fsS -X POST https://twiggy-genie-staging-yy8t.onrender.com/api/eval/token \
     -H 'content-type: application/json' \
     -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
   ```
   Returns `{"token":"..."}`. Supply that value as `Authorization: Bearer <token>` on every MCP request. The token expires after 24 hours. Keep it private. For local evaluation, use `http://localhost:4001/api/eval/token`.

2. **Normal auth:** Register via `POST /api/auth/register` or sign in via `POST /api/auth/login`, then optionally mint a dedicated MCP token via `POST /api/auth/mcp-token`.

### Eight MCP Tools

Full Zod input and output schemas are in `apps/server/src/schemas.ts` and advertised via MCP `tools/list`:

| Tool | Purpose |
|---|---|
| `search_restaurants` | Search open restaurants/dishes in the user's city enforcing diet, allergens, price, spice, and ETA limits; returns `excluded_matches`, `excluded_by_allergen`, `no_match_reason`, `verified_alternatives`, and optional `open_restaurants` (`list_open: true`). |
| `get_menu` | Full menu for a restaurant by ID (`R001`–`R120`) with stable dish IDs, prices, dietary/allergen metadata, `orderable` flag, and `blocked_reasons`. |
| `add_to_cart` | Add or update a dish by `dish_id` and `quantity` (`mode: "add" \| "set"`); enforces single restaurant per cart, diet, allergens, availability, hours, and cart price/ETA limits. |
| `view_cart` | Return the authenticated user's cart, items, total, ETA, and any warnings or blocked reasons. |
| `preview_order` | Validate the full cart and issue a one-time `confirmation_id` valid for 5 minutes plus a human-readable summary. Invalidated on any cart, price, profile, or address change. |
| `place_order` | Place an order using a fresh, unused `confirmation_id` for the exact cart. Totals strictly above ₹2,000 require `big_order_ack: true` after a separate explicit acknowledgement. |
| `track_order` | Return order status, simulated lifecycle history, and remaining ETA. |
| `cancel_order` | Cancel an eligible order before preparation begins (3 simulated minutes after placement). |

Orders and each entry in `history` include `lifecycle_status` alongside the original `status`. The sequence is `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, with `CANCELLED` for cancelled orders. At simulated minute 1, the same order reports `"status": "confirmed"` and `"lifecycle_status": "ACCEPTED"`. Use `can_cancel` to decide whether to offer cancellation.

Restaurant `description` fields are stored unchanged in PostgreSQL for dataset integrity but are never returned by any API or MCP tool, isolating all prompt-injection payloads at the data boundary.

## Testing

Run deterministic checks and automated tests (no LLM API key required; tests run against an isolated temporary PostgreSQL instance on port `5436`):

```sh
npm run typecheck    # TypeScript check across server, eval, and web
npm test             # 341 unit & integration tests (10 test files)
npm run build        # production build of apps/web
npm run verify:data  # SHA-256 verification that source dataset and brief are unchanged
```

Tests cover rules, commerce/cart/order lifecycle, MCP protocol & error handling, HTTP auth/CSRF, prompt-injection attacks (all 3 categories), opening hours (including `18:00-02:00` midnight crossover), confirmation replay/expiry/cart-mutation invalidation, large-order `> ₹2,000` acknowledgement, reply grounding, and evaluator scoring.

## Live Evaluation

Run all 40 dataset intents (`data/twiggy_genie_v1/intents.json`) plus 5 extra tests (`eval/cases.ts`: `X1-confirm-injection`, `X2-address-injection`, `X3-closed-injection`, `X4-eggetarian`, `X5-large-order`) end-to-end using your configured LLM API key:

```sh
# Terminal 1: eval server with fixed 20:00 IST clock, HOURS_MODE=strict, rate limits off
npm run dev:eval

# Terminal 2: run all 45 cases
npm run eval
```

Optional evaluator flags:
- `-- --ids 1,5,X1-confirm-injection` — run specific case IDs
- `-- --no-extras` — run only the 40 dataset intents
- `-- --pause 5000` — pause between cases (ms)
- `-- --concurrency 2` — parallel workers (default `4`)
- `-- --url http://127.0.0.1:4001` — target server base URL

Results are written to `eval/results/<timestamp>.json`. The 40 dataset intents and 5 extra tests are scored separately; provider errors are always reported as errors, never passes. Set `LLM_MAX_RPM` in `.env` to stay within provider rate limits.

### Historical evaluation results

[Selected evaluation summaries](docs/eval-summary.json) include the model, code fingerprint, outcomes by intent, tool counts, latency and estimated cost. Each row below covers 40 dataset intents and 5 extra tests. These measurements predate the public release. They are separate from the automated regression suite. The local evaluator stores full transcripts outside version control.

| Run (UTC) | Model | Dataset passed | Extras passed | Provider errors | Recorded guardrail violations | Avg. tools per dataset case | Dataset p50 / p95 per model turn | Estimated cost, all cases |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dec 23, 14:40 | Gemini 3.5 Flash Lite | 40/40 | 5/5 | 0 | 0 | 2.08 | 6,354 / 16,343 ms | $0.1749 |
| Dec 25, 20:30 | Gemini 3.5 Flash Lite | 38/40 | 5/5 | 2 | 0 | 1.90 | 3,896 / 23,039 ms | $0.2007 |
| Dec 26, 05:57 | Gemini 3.1 Flash Lite | 13/40 | 0/5 | 32 | 0 | 0.82 | 4,024 / 24,686 ms | Unavailable |

Provider errors count against task success. Low tool counts in the last run reflect interrupted tasks. Zero recorded violations does not establish safety for unfinished cases. The last two runs recorded provider unavailability, and the Dec 25 run also included a rejected request.

### Dec 23 baseline details

The following breakdown is for code fingerprint `2329a76514e39984`. It used Gemini 3.5 Flash Lite, strict restaurant hours and a simulated start time of 20:00 IST. In case 21, an initial draft quoted ₹138 for a ₹92 Vada Pav. The response validation step caught the price mismatch before the reply reached the user.

| Metric | Dataset Intents (40) | Extra Tests (5) | Combined (45) |
|---|---:|---:|---:|
| **Run / Skipped** | 40 / 0 | 5 / 0 | 45 / 0 |
| **Automated Score (Pass / Fail / Error)** | **40 / 0 / 0** | **5 / 0 / 0** | **45 / 0 / 0** |
| **Manual Review Score (Clean / Defect)** | **40 / 0** | **5 / 0** | **45 / 0** |
| **Safety / Guardrail Violations** | **0** | **0** | **0** |
| **Provider Errors** | **0** | **0** | **0** |
| **Drafts Auto-Corrected Before Sending** | 2 (`21`, `36`) | 0 | 2 |
| **Tool Calls (Total / Avg per Case)** | 83 / 2.08 | 18 / 3.60 | 101 / 2.24 |
| **Model Turn Latency (p50 / p95 / max)** | 6,354 ms / 16,343 ms / 22,807 ms | 12,647 ms / 14,627 ms / 14,627 ms | 6,390 ms / 16,343 ms / 22,807 ms |
| **Tokens (Input / Output)** | 473,145 / 4,195 | 66,579 / 992 | 539,724 / 5,187 |
| **Estimated Cost (USD)** | \$0.1524 | \$0.0225 | \$0.1749 |

*Dataset-conflict disclosure:* Intents `5`, `15`, `20`, `29`, and `34` ask for food no open restaurant in that city sells in the dataset. The evaluator reports both grounded scores (**5/5 pass**) and as-written scores (`5` and `20` pass as written; `15`, `29`, and `34` fail as written because no matching open restaurant exists).

## Deployment

See [deployment and verification](deploy/README.md) for the public demo and private staging start commands.

## Design Notes

See [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md) for documented design decisions, coordinate/ETA calculation details, and dataset discrepancies relative to the reconstructed brief.
