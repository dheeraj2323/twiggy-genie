# Twiggy Genie — System Architecture

## 1. High-Level Overview

Twiggy Genie is a full-stack AI food-ordering platform built with:

- **Backend (`apps/server`):** Fastify 5 + PostgreSQL + Zod 4 + stateless Streamable HTTP MCP server (`/mcp`).
- **Frontend (`apps/web`):** React 19 + TypeScript + Vite light-theme web application featuring Explore Manually, Ask Genie (text + continuous voice + one-shot composer dictation), Group Orders, Diet Profiles, and Genie Rewards.
- **Official Dataset (`data/twiggy_genie_v1/`):** 120 restaurants (`R001`–`R120`) across 6 Indian cities (`Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune`), 3,000 dishes (`D0001`–`D3000`), and 40 official evaluation intents verified by SHA-256 checksums (`docs/source-checksums.sha256`).

### Public deployment diagram

```mermaid
flowchart TD
    Web["React app in the browser"] -->|Text or transcribed speech| Chat["POST /api/chat"]
    Web -->|Microphone audio| STT["POST /api/voice/transcribe"]
    STT -->|Transcription request| Gemini["Gemini"]
    STT -->|Transcript and validation| Web
    Chat --> Gateway["ConversationGateway"]
    Gateway --> Genie["Genie agent"]
    Genie -->|Turn context| Gemini
    Gemini -->|Tool proposals and replies| Genie
    Genie -->|In-process MCP client| Tools["Eight shared MCP tools"]
    External["External MCP client"] -->|Fresh profile| Eval["POST /api/eval/token"]
    Eval -->|Bearer token| External
    External -->|Streamable HTTP with bearer token| Remote["POST /mcp"]
    Remote -->|Authenticated user| Tools
    Web -->|Session cookie| API["Commerce REST endpoints"]
    Tools --> Services["Catalogue, cart and order services"]
    API --> Services
    Services --> DB[("PostgreSQL")]
    Eval --> DB
    Genie -->|Conversation state and tool records| DB
    Chat -->|SSE tool events, replies and cards| Web
```

The web app and the external client reach the same domain services. The external client supplies a bearer token on every request. For browser voice, the client waits for the spoken preview to finish and binds the next clear approval to that preview. Optional GPT-Live transport is described separately below.

### Core data model

The [initial schema](apps/server/migrations/001_init.sql) defines the ownership relationships. [Subsequent migrations](apps/server/migrations) extend them with ETA limits, diet settings, rewards, coupons, group ordering and allergy state.

| Relationship | Stored information and purpose |
| --- | --- |
| `users` → `profiles`, `auth_tokens` | A profile holds delivery and dietary preferences. Multiple expiring tokens can belong to one user. The database stores token hashes. |
| `restaurants` → `dishes` | Each dish references a restaurant. Search combines the menu with restaurant hours and distance from the delivery location. |
| `users` → `carts` → `cart_items` | The user ID is the cart key. A row per dish stores quantity. The cart version changes when checkout-relevant state changes. |
| `users` → `confirmations` → `orders` | A preview binds its owner, cart version, content hash, total and expiry. A unique confirmation reference on each order prevents a second order from the same preview. |
| `orders` → `order_items`, `order_status_history` | Item names, quantities and prices are captured at purchase. History records each simulated status and timestamp. |
| `users` → `conversations` → `messages`, `tool_calls` | The conversation holds turn state and a busy lease. Messages and tool results support replay and the visible trace. |

### Design trade-offs

- **Shared tools.** The in-process MCP client saves a network hop and shares tool schemas with remote clients. It cannot exercise HTTP authentication or origin handling, so [transport tests](apps/server/test/mcp.test.ts) and a [live SDK check](scripts/check-live.mjs) cover that boundary.
- **Preview validity.** Rechecking the cart and restricting a confirmation to one use protects against a stale price or duplicate checkout. Changing the cart after preview requires a new preview, even if the customer already agreed to the earlier one.
- **Order updates.** The server derives simulated status from elapsed time. The browser refreshes active orders every ten seconds. This avoids a delivery worker, with a possible delay before a new status appears. Chat replies and tool events stream separately over SSE.
- **Language ambiguity.** A spoken choice is tied to a single list in the same conversation. When an order cannot be distinguished safely, the user must clarify. This adds a turn but prevents selecting an order by recency alone.

## 2. Core Ordering & Safety Invariants

All hard safety rules are enforced deterministically in server-side domain code (`apps/server/src/domain/rules.ts`, `orders.ts`, `catalog.ts`), never delegated to the LLM:

- **Diet & Allergens:** `veg`, `jain`, `eggetarian`, `nonveg` + normalized allergen lists. Dishes with `allergens: null` fail closed (`ALLERGEN_UNVERIFIED`) for users with allergies.
- **Opening Hours & City Delivery:** Evaluated in `Asia/Kolkata` (IST), supporting overnight opening windows crossing midnight (`18:00-02:00`).
- **Prompt Injection Isolation:** Restaurant `description` text (containing 8 prompt-injection payloads) is preserved in PostgreSQL for dataset integrity and never returned to any API response, MCP tool, or LLM prompt.
- **Confirmation & Large-Order Guard:** `place_order` is withheld from LLM tool definitions (`modelTools`). Orders require a short-lived (5-minute) `confirmation_id` bound to exact user, cart version, cart hash, and total; orders strictly above ₹2,000 require a separate `big_order_ack: true`.
- **Eight MCP Tool Contracts (`/mcp`):** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order` remain strictly preserved and untouched by bonus REST features.

## 3. Automatic AI Provider & Model Failover

Implemented in `apps/server/src/agent/failover.ts` and `provider.ts`:

- **Ordered Chain:** Configured via server-side environment variables (`AI_PRIMARY_PROVIDER`/`MODEL`, `AI_FALLBACK_1..4_PROVIDER`/`MODEL`, `AI_FAILOVER_ENABLED`, `AI_PROVIDER_COOLDOWN_MS`). Supports `gemini` (`@google/genai`) and `anthropic` (`@anthropic-ai/sdk`).
- **Centralized Error Classification:** Fails over only on retryable provider capacity/quota/outage errors (`429`, `503`, `529`, timeouts, `QuotaFailure`). Never fails over on `401`/`403` auth errors, `400` invalid requests, safety refusals, or business-rule errors.
- **Circuit Breaker:** In-memory per-process `ProviderHealthManager` skips quota-exhausted models during their provider-reported reset or configured cooldown and re-enables them automatically after cooldown expiry. Shared across Genie chat and voice transcription (`POST /api/voice/transcribe`).
- **MCP Tool Safety:** Completed read-only and mutating tool calls are preserved in turn history (`added`); a mutating-tool replay guard prevents duplicate `add_to_cart` or `cancel_order` calls after mid-turn failover; unexpected mutation timeouts trigger authoritative backend state inspection (`MUTATION_OUTCOME_UNKNOWN`).

## 4. Voice Assistant & One-Shot Dictation

- **Mode A — Composer One-Shot Dictation (`apps/web/src/lib/voiceDictation.ts`):** Independent from continuous voice mode. Uses Web Audio VAD (`250 ms` min speech, `1,300 ms` silence auto-stop, `30 s` max cap), stops all `MediaStreamTrack`s and closes `AudioContext` immediately after capture (before transcription runs), inserts editable text into the composer, never auto-submits, and never triggers TTS.
- **Mode B — Continuous Voice (`apps/web/src/lib/continuousVoiceEngine.ts`):** Hands-free continuous listening with automatic submission, explicit `origin: "voice"` + `voiceSessionId` + `requestId` TTS isolation (text-originated turns always remain silent), barge-in interruption, and 20-second post-response inactivity auto-termination.
- **Single-Microphone Ownership:** Dictation is disabled whenever a continuous voice session is active; starting continuous voice cancels any in-progress dictation first.

## 5. Bonus Feature A — Group Ordering Through a Shared Link

### Database Schema (`apps/server/migrations/006_group_orders.sql`)

Additive tables referencing existing `users`, `restaurants`, `dishes`, `confirmations`, and `orders`:

- `group_orders`: Canonical group state (`OPEN`, `LOCKED`, `PREVIEWED`, `PLACED`, `CANCELLED`, `EXPIRED`), `host_user_id`, `restaurant_id`, optional `group_budget`, monotonic `revision`, `invite_token_hash` (unique SHA-256), `invite_expires_at`, `order_id` (nullable until placed), `locked_at`, `expires_at`.
- `group_order_members`: Unique `(group_order_id, user_id)`, `role` (`HOST` | `MEMBER`), `status` (`ACTIVE` | `LEFT` | `REMOVED`), privacy-safe `display_label`.
- `group_order_items`: Unique `(group_order_id, member_user_id, dish_id)`, `quantity` (`1..50`).
- `group_order_confirmations`: Binds `confirmations(id)` to `(group_order_id, host_user_id, group_revision, group_hash, total)`.

### Invitation & Membership Security

- Invite tokens are generated with 192 bits of cryptographic randomness (`grp_` + 24 base64url bytes) and never contain any user's auth token.
- Only the SHA-256 hash (`invite_token_hash`) is stored in PostgreSQL; raw invitation tokens are returned only to the authorized host over HTTP responses when creating or rotating an invite.
- **Application Logging Security (`apps/server/src/http.ts`, `logging.ts`, `chat.ts`, `mcp.ts`, `agent/genie.ts`, `agent/provider.ts`):**
  - Fastify request logging uses an explicit allowlist request serializer (`method`, registered route template `routeOptions?.url`, or safe constant `"unmatched"`), excluding raw request URLs, path parameter values (such as `/group/:token`), query strings, headers, cookies, and request bodies while preserving correlation IDs (`reqId`), response status codes, timestamps, and response durations.
  - Structured Pino redaction paths cover `authorization`, `cookie`, `invite_token`, `invite_url`, `password`, `access_token`, `refresh_token`, `audio_base64`, and `sdp` (including `req.headers.*`, `req.body.*`, and nested single-level variants).
  - HTTP 5xx exception handlers (`setErrorHandler`, `/api/chat`, `/mcp`) and the Pino `err` serializer project error types, application codes, runtime codes, and HTTP statuses through explicit trusted allowlists (`apps/server/src/logging.ts`), omitting untrusted codes and projecting untrusted error names/codes to safe fallbacks (`"Error"` / `"INTERNAL"`) while never logging raw exception messages, stack traces, nested causes, or request payloads.
  - Inner diagnostic catches (`createMcpServer` tool handler, `genieService` internal 5xx turn catch, and `providerError`) emit only fixed event messages with trusted operational fields (verified tool name, numeric HTTP status, trusted error code, trusted provider name, and bounded failure category), keeping raw exception objects, SDK bodies, message history, and request fragments out of stderr while keeping original exceptions available to error classification and failover logic.
  - Automated logging security regression coverage is enforced in `apps/server/test/request-logging.test.ts` and `apps/server/test/p003-review.test.ts`.
  - **Infrastructure boundary:** These controls apply to Twiggy Genie's application logs (Fastify/Pino stdout and server stderr) only. External reverse proxies, hosting access logs, CDNs, APM/error-reporting services, and historical log stores are outside the application process and must be separately configured and verified in production deployments so URLs like `/group/<token>` or sensitive query parameters are not recorded externally.
- Joining requires authentication (`POST /api/groups/join` and `POST /api/groups/:id/join`, rate-limited to `15/min`). Opening `/group/<token>` while signed out saves the token in `sessionStorage`, completes login/registration, and restores it automatically.
- Non-members receive `404` on group endpoints to prevent group ID enumeration. Hosts can rotate/revoke invites at any time while `OPEN`.

### Per-Participant Restrictions & Checkout Flow

- Every item addition or update locks `group_orders` `FOR UPDATE`, validates restaurant open hours, enforces **that specific member's** own `diet`, `allergens`, and `budget`, enforces optional `group_budget`, and increments `revision`.
- **Privacy:** Another member's exact allergy list, diet profile, or personal budget is never returned to other participants.
- **Host Checkout (`OPEN → LOCKED → PREVIEWED → PLACED`):**
  1. Host locks the group (`POST /api/groups/:id/lock`), preventing further edits.
  2. Host previews (`POST /api/groups/:id/preview`), revalidating every participant's current profile, live prices, and restaurant availability, issuing a 5-minute `confirmation_id` in `confirmations` + `group_order_confirmations`.
  3. Host explicitly confirms (`POST /api/groups/:id/confirm`), verifying host ownership, unused/unexpired confirmation, exact revision/hash/total match, and ₹2,000 `big_order_ack` if applicable.
  4. Atomically creates a genuine canonical `orders` row owned by `host_user_id` with aggregated `order_items` and `order_status_history`, without modifying or clearing the host's personal cart (`carts`/`cart_items`).
  5. Single-user `/api/orders` and `/api/checkout/place` reject group confirmation IDs (`CHECKOUT_CHANNEL_MISMATCH`).
  6. Authorized members can view live simulated order status via `GET /api/groups/:id/status`; only the host can cancel (delegating to `orderService.cancel` once placed).

## 6. Bonus Feature B — Weather & Time-Based Recommendations

### Weather Provider & Caching (`apps/server/src/domain/weather.ts`)

- **Provider:** Pluggable `WeatherProvider` interface defaulting to the public **Open-Meteo** forecast API (`https://api.open-meteo.com/v1/forecast`).
- **Six-City Coordinate Mapping:** Resolves coordinates strictly from the canonical 6-city `CITIES` table in `rules.ts` using the authenticated user's saved profile city (never trusts client coordinates; never requests browser GPS).
- **Attribution & Licensing:** Public Open-Meteo is free for non-commercial use under CC BY 4.0. `"Weather data by Open-Meteo"` with a link to `https://open-meteo.com/` is displayed wherever weather data appears. Commercial deployments should configure a licensed provider or disable weather (`WEATHER_ENABLED=false` / `WEATHER_PROVIDER=disabled`).
- **Caching & Resilience:** Bounded per-city in-memory cache (`WEATHER_CACHE_TTL_MS=900000`, 15 min) with a short upstream timeout (`WEATHER_TIMEOUT_MS=3000`). On provider errors/timeouts, serves bounded stale cache (`is_stale: true`, up to 6 hours) if available, or degrades cleanly to time-only suggestions (`weather: null`) without ever fabricating weather or blocking Explore/cart/checkout.

### Daypart & Grounded Ranking (`apps/server/src/domain/contextual.ts`)

- **Server-Side IST Dayparts (`Asia/Kolkata`):**
  - `05:00–11:29` — Breakfast time
  - `11:30–15:59` — Lunch time
  - `16:00–18:59` — Evening snacks
  - `19:00–22:29` — Dinner time
  - `22:30–04:59` — Late night
- **Strict Pipeline:** Hard diet/allergen/availability filters → profile city & IST opening hours (including `18:00-02:00` overnight) → budget & ETA → conservative catalogue-name/cuisine weather & daypart ranking → up to 3 grounded dishes. Never overrides safety rules and never mutates the cart.
- **Genie Integration:** Weather is fetched in `genie.ts` only when `detectContextIntent(text)` identifies an explicit weather/time recommendation query—never blindly injected into every chat turn—and uses existing `search_restaurants`/`get_menu` MCP tools.

## 7. Honest Limitations

- **No payment gateway or split billing:** Group ordering creates one canonical order owned by the host; bill splitting and payment collection are not implemented.
- **Simulated order tracking** uses `SIM_SPEED`. Orders and each history entry expose `lifecycle_status` (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED`). The stored and backward-compatible `status` values remain `placed → confirmed → preparing → out_for_delivery → delivered`, or `cancelled`. The restaurant accepts at simulated minute 1. Cancellation remains available until preparation starts at minute 3. User confirmation of a preview is a separate action.
- **In-memory caches & circuit breaker:** `ProviderHealthManager` and the 6-city weather cache are per-process in-memory stores; multi-instance production deployments would require a shared store (e.g. Redis).
- **Catalogue nutrition & temperature metadata:** The official dataset does not include calories, protein, or dish serving temperatures; Genie never fabricates missing nutritional or temperature claims.
- **Open-Meteo public API:** Suitable for non-commercial evaluation/development only; swap `WeatherProvider` for commercial use.


## Optional GPT-Live 1.2 voice architecture

The public demo uses the Gemini and browser speech path shown above. The following diagram applies when the OpenAI integration is explicitly enabled.

```
Browser (WebRTC audio + oai-events DC)        Browser (Text UI + SSE)
        │  SDP offer (auth cookie/Bearer)           │  POST /api/chat (origin="text")
        ▼                                           │  GET  /api/conversations/:id/events
POST /api/voice/live/session                        │
        │  POST /v1/live/sessions (gpt-live-1.2,    │
        │    delegation.type="client")              │
        ├──► Sideband WS (/v1/live/sessions/{id}/attach)
        │      • buffers session.input_transcript.delta
        │      • on session.delegation.created:
        │          1. deduplicates delegation.id
        │          2. sends session.thinking.append (quiet progress)
        │          3. calls ConversationGateway.processTurn(origin="voice")
        │          4. sends session.commentary.append (verified summary)
        ▼                                           ▼
              ConversationGateway (apps/server/src/agent/conversationGateway.ts)
                • request deduplication by (userId, conversationId, requestId)
                • live SSE broadcast to authenticated conversation subscribers
                • silent text-turn sync -> session.thinking.append (never spoken)
                                      │
                                      ▼
                    Genie Agent (genieService) + FailoverProvider
                    + 8 in-process MCP tools + Grounding/Claims +
                    Deterministic code-gated place_order + PostgreSQL
```

### Security, Safety & Operational Invariants
- **Secret isolation:** `OPENAI_API_KEY` stays strictly server-side; `GET /api/voice/config` returns only non-secret flags and timeouts. SDP offers are redacted from Fastify logs.
- **No unrestricted GPT-Live tools:** No ordering or commerce tool schemas are passed to OpenAI GPT-Live; every search, cart mutation, preview, placement, tracking, and cancellation executes inside the Twiggy backend with full dietary, allergen, budget, ETA, opening-hours, prompt-injection, and confirmation checks.
- **Confirmation safety:** `place_order` remains withheld from all models and code-gated on an unambiguous `"yes"` immediately following a fresh preview (plus second acknowledgement above ₹2,000 and expiry/cart-hash checks).
- **Resource & session limits:** Max 1 active Live session per user (`409 LIVE_SESSION_LIMIT`), server-enforced `OPENAI_LIVE_MAX_SESSION_MINUTES` (default 55m, below OpenAI's 60m hard cap), and client-enforced 20-second post-response inactivity timeout (`VOICE_IDLE_TIMEOUT_MS`).
- **Safe rollback:** `VOICE_PROVIDER=legacy` + `OPENAI_LIVE_ENABLED=false` is the default. If `OPENAI_API_KEY` is missing when `OPENAI_LIVE_ENABLED=true`, startup fails fast without leaking secrets; runtime upstream failures degrade cleanly with `503 LIVE_VOICE_UNAVAILABLE` while text Genie, Explore Manually, Group Ordering, Rewards, Diet Mode, and one-shot composer dictation remain 100% functional.
