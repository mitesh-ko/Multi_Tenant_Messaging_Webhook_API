# Multi-Tenant Messaging Webhook API

A multi-tenant messaging REST API and durable provider-webhook pipeline built with **Node.js 22, Express, TypeScript (strict), PostgreSQL 16, Redis, and BullMQ**, following a strict **3-Tier Layered Architecture** (`Controller -> Service -> Repository`).

> **Project Status (Phase 1 Foundation Complete):** Core Express + TypeScript server, error/validation pipeline, Pino structured logging, BullMQ dispatcher/worker, PostgreSQL 16 + Knex setup and migrations (`messages`, `webhook_events`), `x-tenant-id` middleware, `/health` DB probe, and Docker Compose (`postgres`, `redis`, `api`, `worker`) are implemented. Feature modules (`messages`, `webhooks`), token-bucket rate limiting, and `/metrics` are planned for Phases 2–6.

---

## 1. Overview & Architecture

Providers send delivery-status webhook events (`SENT`, `DELIVERED`, `READ`, `FAILED`) that may be retried, duplicated, arrive concurrently, or arrive out of order.

**Guiding Principles**
- **PostgreSQL is the single source of truth:** Nothing is acknowledged before it is committed (`INSERT ... ON CONFLICT DO NOTHING`).
- **Redis is a delivery and throttling mechanism only:** Wiping Redis loses no committed data; a repeatable sweeper re-enqueues stuck `PENDING` events (inbox/outbox pattern).
- **Strict 3-Tier Layering:**
  - **Controller:** HTTP transport, parameter extraction, `ApiResponse` formatting.
  - **Service:** Domain invariants, status transition rules, transaction boundaries, typed `AppError` subclasses.
  - **Repository:** SQL/Knex queries, row locking (`SELECT ... FOR UPDATE`), tenant isolation.

```
                         ┌─────────────────────────────────────┐
                         │           HTTP Request              │
                         └──────────────────┬──────────────────┘
                                            │
                                            ▼
┌───────────────────────────────────────────────────────────────────────────────┐
│ Middleware Pipeline                                                           │
│  Helmet • CORS • X-Request-Id • Pino Logger • Rate Limiter (Token Bucket)     │
│  • Tenant Middleware (x-tenant-id on /messages & /conversations)              │
│  • Zod Request Validation                                                     │
└───────────────────┬─────────────────────────────────────────┬─────────────────┘
                    │                                         │
      Messages API  │                                         │ Provider Webhook
                    ▼                                         ▼
┌───────────────────────────────────────┐   ┌───────────────────────────────────┐
│ Messages Controller -> Service ->     │   │ Webhooks Controller -> Service -> │
│ Repository                            │   │ Repository                        │
│ • ULID ID generation                  │   │ • Lookup message (404 if unknown) │
│ • Insert message (status: QUEUED)     │   │ • Compute payload SHA-256 hash    │
│ • Keyset cursor pagination            │   │ • INSERT webhook_events (PENDING) │
└───────────────────┬───────────────────┘   │   ON CONFLICT (event_id) DO NOTHING│
                    │                       │ • New -> enqueue BullMQ -> 202    │
                    │                       │ • Same hash -> 200 (duplicate)    │
                    │                       │ • Diff hash -> 409 (conflict)     │
                    ▼                       └─────────────────┬─────────────────┘
             ┌──────────────┐                                 │
             │ PostgreSQL 16│◄────────────────────────────────┘
             │ (Truth Store)│◄────────────────┐
             └──────────────┘                 │
                                              │ BEGIN
                                              │ SELECT message FOR UPDATE
             ┌──────────────┐   BullMQ Job    │ Apply rank transition rules
             │    Redis     ├────────────────►│ Update message + event result
             │ Queue & Rate │                 │ COMMIT (retry/backoff -> DLQ)
             │   Limiter    │◄────────────────┤
             └──────────────┘  Sweeper Job    │
                             (stuck PENDING)  │
```

---

## 2. Tech Stack

| Concern | Choice | Purpose |
| :--- | :--- | :--- |
| **Runtime** | Node.js 22, TypeScript 5.8 (strict), Express 4 | Type-safe HTTP server & ESM build (`tsx` / `tsup`) |
| **Database** | PostgreSQL 16 | Transactions, `SELECT ... FOR UPDATE`, `ON CONFLICT` |
| **Migrations / Queries** | Knex | Reproducible SQL schema & migrations (`npm run migrate`) |
| **Validation** | Zod | Strict DTO & environment validation |
| **Queue** | BullMQ on Redis | Async webhook processing, exponential backoff, DLQ |
| **Rate Limiting** | Token bucket (Redis Lua + in-memory fallback) *(Phase 4)* | Atomic per-tenant & per-IP throttling |
| **Logging** | Pino + `pino-http` | Structured JSON logs, correlation IDs, field redaction |
| **Metrics** | `prom-client` at `/metrics` *(Phase 4)* | Event counters, queue depth, latency |
| **Testing** | Vitest + Supertest + Testcontainers *(Phase 5)* | Unit tests + real Postgres & Redis integration tests |
| **Packaging** | Docker + Docker Compose | Multi-stage Alpine container & local stack |

---

## 3. Prerequisites & Setup

### Prerequisites
- **Node.js** `22+`
- **Docker** & **Docker Compose** (for PostgreSQL 16 and Redis 7.2)

### Install & Configure

```bash
# 1. Install dependencies
npm install

# 2. Create local environment file from placeholders
cp .env.example .env
```

### Run & Migration Commands

```bash
# Start Postgres, Redis, API, and Worker containers
docker compose up -d --build

# Run database migrations
npm run migrate

# Start API or worker in dev watch mode
npm run dev
npm run dev:worker

# Build production bundle (dist/server.js, dist/worker.js, dist/database/migrate.js)
npm run build

# Start built server or worker
npm start
npm run start:worker

# Typecheck, lint, and test
npm run typecheck
npm run lint
npm run test
npm run test:watch
npm run test:coverage
```

---

## 4. API Reference & Examples

All success responses use the `ApiResponse` envelope (`success`, `statusCode`, `message`, `data`, optional `meta`, `timestamp`). Errors return `success: false`, `statusCode`, `message`, `errorCode`, optional `errors`/`details`, and the `X-Request-Id` response header.

| Endpoint | Method | Success | Error Responses | Status |
| :--- | :--- | :--- | :--- | :--- |
| `/health`, `/healthz`, `/livez`, `/readyz` | `GET` | `200` (`status`, DB check) | `503` when DB/service unhealthy | Implemented |
| `/docs`, `/api-docs`, `/openapi.yaml` | `GET` | `200` | `404` if spec missing | Implemented |
| `/metrics` | `GET` | `200` Prometheus text | — | Planned (Phase 4) |
| `/api/v1/messages` | `POST` | `201` created message (`QUEUED`) | `400` validation, `403` tenant mismatch, `429` rate limit | Planned (Phase 2) |
| `/api/v1/conversations/:conversationId/messages` | `GET` | `200` items + `pageInfo` (`nextCursor`, `hasMore`) | `400` invalid cursor/limit | Planned (Phase 2) |
| `/api/v1/messages/:messageId` | `GET` | `200` message details & timestamps | `404` unknown or cross-tenant | Planned (Phase 2) |
| `/api/v1/webhooks/provider` | `POST` | `202` accepted, `200` duplicate | `400` invalid, `404` unknown message, `409` payload conflict, `429` rate limit | Planned (Phase 3) |

### Example `curl` Commands *(Target API)*

#### 1. Create a Message
```bash
curl -i -X POST http://localhost:4000/api/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-a" \
  -d '{
    "tenantId": "tenant-a",
    "conversationId": "conv-100",
    "to": "+919876543210",
    "text": "Your Order has shipped"
  }'
```

#### 2. Get Message Details & Timestamps
```bash
curl -i http://localhost:4000/api/v1/messages/<messageId> \
  -H "x-tenant-id: tenant-a"
```

#### 3. List Conversation History (Cursor Pagination)
```bash
curl -i "http://localhost:4000/api/v1/conversations/conv-100/messages?limit=20" \
  -H "x-tenant-id: tenant-a"

# Next page using returned nextCursor
curl -i "http://localhost:4000/api/v1/conversations/conv-100/messages?limit=20&cursor=<nextCursor>" \
  -H "x-tenant-id: tenant-a"
```

#### 4. Send Provider Webhook Event
```bash
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-001",
    "messageId": "<messageId>",
    "status": "DELIVERED",
    "occurredAt": "2026-10-16T08:30:00.000Z"
  }'
```

#### 5. Duplicate Webhook Demo (Same `eventId` & Payload -> `200`, No Re-application)
```bash
# Re-sending evt-001 returns 200 with duplicate: true
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-001",
    "messageId": "<messageId>",
    "status": "DELIVERED",
    "occurredAt": "2026-10-16T08:30:00.000Z"
  }'

# Re-using evt-001 with a different payload returns 409 Conflict
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-001",
    "messageId": "<messageId>",
    "status": "READ",
    "occurredAt": "2026-10-16T08:35:00.000Z"
  }'
```

#### 6. Out-of-Order Webhook Demo (`READ` followed by `SENT`)
```bash
# 1) Advance message to READ
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-002",
    "messageId": "<messageId>",
    "status": "READ",
    "occurredAt": "2026-10-16T08:35:00.000Z"
  }'

# 2) Late SENT arrives after READ -> message stays READ, event recorded as IGNORED_STALE
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-003",
    "messageId": "<messageId>",
    "status": "SENT",
    "occurredAt": "2026-10-16T08:25:00.000Z"
  }'
```

---

## 5. Database Schema & Indexes

### `messages`
| Column | Type / Notes |
| :--- | :--- |
| `id` | ULID (Primary Key) |
| `tenant_id` | Tenant identifier (indexed in all lookups) |
| `conversation_id` | Conversation identifier |
| `to_number` | Recipient phone number |
| `body` | Message text |
| `status` | `QUEUED`, `SENT`, `DELIVERED`, `READ`, `FAILED` |
| `created_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, `updated_at` | UTC timestamps (status timestamps backfilled once via `COALESCE`) |
| `version` | Integer incremented on every update (optimistic concurrency) |

**Indexes:**
- `(tenant_id, conversation_id, created_at, id)` — stable keyset cursor pagination
- `(tenant_id, id)` — tenant-scoped message lookup

### `webhook_events`
| Column | Type / Notes |
| :--- | :--- |
| `event_id` | Unique provider event ID |
| `message_id` | Referenced message ID |
| `status` | Incoming status (`SENT`, `DELIVERED`, `READ`, `FAILED`) |
| `occurred_at` | Provider event timestamp |
| `received_at` | Ingestion timestamp |
| `payload_hash` | SHA-256 hash of canonical payload (detects `eventId` payload mismatch -> `409`) |
| `state` | `PENDING`, `PROCESSING`, `PROCESSED`, `DEAD` |
| `result` | `APPLIED`, `IGNORED_STALE`, `IGNORED_INVALID_TRANSITION` |
| `attempts`, `last_error`, `processed_at` | Retry tracking and completion timestamp |

**Indexes:**
- Unique index on `(event_id)` — atomic deduplication via `INSERT ... ON CONFLICT (event_id) DO NOTHING`
- `(state, received_at)` — efficient lookup for the pending-event sweeper

---

## 6. Status Transition Rules

Ordering uses **status rank**, not `occurredAt`. `occurredAt` only populates status timestamp columns once (`COALESCE`), so a late `SENT` event backfills `sent_at` without regressing the message's status.

| Current Status (Rank) | Incoming `SENT` (1) | Incoming `DELIVERED` (2) | Incoming `READ` (3) | Incoming `FAILED` (Terminal) |
| :--- | :--- | :--- | :--- | :--- |
| `QUEUED` (0) | `APPLIED` -> `SENT` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| `SENT` (1) | `IGNORED_STALE` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| `DELIVERED` (2) | `IGNORED_STALE` | `IGNORED_STALE` | `APPLIED` -> `READ` | `IGNORED_INVALID_TRANSITION` |
| `READ` (3) | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_INVALID_TRANSITION` |
| `FAILED` (Terminal) | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_STALE` |

---

## 7. Assumptions

- **Tenant Authentication (`x-tenant-id`):** For this assignment, the `x-tenant-id` header represents the authenticated tenant (in production, tenant identity would be extracted from a verified JWT claim or API key).
- **Header vs. Body Tenant Consistency:** On `POST /api/v1/messages`, if body `tenantId` differs from the `x-tenant-id` header, the API rejects the request with `403 Forbidden`.
- **Cross-Tenant Reads Return `404`:** Querying a message or conversation belonging to another tenant returns `404 Not Found` (not `403`) so resource existence is never leaked across tenants.
- **Webhook Tenancy & Auth:** External providers do not send `x-tenant-id`. The tenant is derived from the `messageId` referenced by the event (unknown `messageId` returns `404` and stores nothing). The webhook endpoint supports an optional shared secret header (`x-webhook-secret` configured via environment variables).

---

## 8. Trade-offs & Limitations

- **Eventual Consistency (`202 Accepted`):** `POST /api/v1/webhooks/provider` commits the event to `webhook_events` (`PENDING`) and returns `202` before the worker updates `messages`. A `GET /api/v1/messages/:id` immediately after `202` may briefly show the previous status until the worker commits.
- **Single-Region PostgreSQL:** Simplifies ACID transactions (`SELECT ... FOR UPDATE`) and uniqueness constraints, but high-volume production scale would require partitioning by `messageId` / `tenantId`, a partitioned broker (Kafka/SQS), and CDC outbox publishing.
- **Redis Outage Behavior:** If Redis is temporarily unavailable, webhook events remain safely persisted in `webhook_events` (`PENDING`) and are picked up by the repeatable sweeper once Redis recovers. The token-bucket rate limiter falls back to an in-memory store (per-process rather than globally shared).

---

## 9. Observability

- **Structured Logging (Pino):** Every request and log line carries `X-Request-Id` (`req.id`), returned in response headers.
- **PII & Secret Redaction:** Message `body`/`text` and secrets (`authorization`, `cookie`, `x-webhook-secret`) are never logged, and phone numbers are masked (e.g., `+91*****3210`).
- **Metrics (`GET /metrics`, Phase 4):** Exposes Prometheus counters/histograms for webhook events received, applied, stale, duplicate, failed, BullMQ queue depth, and processing latency.

---

## 10. Project Structure & Troubleshooting

### Current Project Structure

```text
.
├── .github/workflows/ci.yml       # CI pipeline (typecheck, lint, build, test)
├── src/
│   ├── @types/express.d.ts        # Express Request augmentation (id, tenantId)
│   ├── config/                    # Zod env, PostgreSQL/Knex, Redis, Logger, CORS
│   ├── constants/http-status.ts   # HTTP status constants
│   ├── database/
│   │   ├── migrations/            # Knex migrations (messages, webhook_events)
│   │   └── migrate.ts             # Programmatic & CLI migration runner
│   ├── docs/stoplight.ts          # OpenAPI YAML & Stoplight Elements UI handlers
│   ├── errors/                    # AppError hierarchy
│   ├── middlewares/               # tenant, request-id, request-logger, validate, rate-limiter, error
│   ├── modules/health/            # /health, /healthz, /livez, /readyz
│   ├── routes/                    # /api/v1 router
│   ├── shared/
│   │   ├── jobs/                  # BullMQ JobDispatcher, JobRegistry, JobWorker, types
│   │   └── utils/                 # api-response, async-handler, date.util
│   ├── app.ts                     # Express middleware stack
│   ├── server.ts                  # HTTP server & graceful shutdown
│   └── worker.ts                  # Standalone BullMQ worker & graceful shutdown
├── tests/
│   ├── integration/               # error.test.ts, health.test.ts
│   └── unit/                      # date.util.test.ts, job-dispatcher.test.ts, tenant.middleware.test.ts
├── Dockerfile                     # Multi-stage Node 22 Alpine build
├── docker-compose.yml             # Postgres 16, Redis 7.2, API, and Worker stack
├── openapi.yaml                   # OpenAPI 3.0 specification (updated in Phase 6)
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### Troubleshooting
- **Database health check returns `503`:** Ensure PostgreSQL is running (`docker compose up -d postgres`), check `DATABASE_URL` or `POSTGRES_*` env vars, and verify `npm run migrate` has been applied.
- **Redis disabled in local dev:** Set `REDIS_ENABLED=false` in `.env` to run the job dispatcher in async in-memory fallback mode without a local Redis server.
- **TypeScript / Test checks fail before install:** Run `npm install` first so `node_modules` (TypeScript, ESLint, Vitest) is present.

---

## Community & Code of Conduct

Please review [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) before contributing.
