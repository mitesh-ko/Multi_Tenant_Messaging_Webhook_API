# Multi-Tenant Messaging Webhook API

A production-oriented multi-tenant messaging REST API and durable provider-webhook pipeline built with **Node.js 22, Express, TypeScript (strict), PostgreSQL 16, Redis, and BullMQ**, following a strict **3-Tier Layered Architecture** (`Controller -> Service -> Repository`).

- **System Design & Architecture Notes:** [docs/DESIGN.md](./docs/DESIGN.md)
- **OpenAPI 3.0 Specification:** [openapi.yaml](./openapi.yaml) (also served interactively at `/docs` and `/api-docs`)
- **Postman Collection (v2.1.0):** [postman_collection.json](./postman_collection.json)

---

## Table of Contents

- [1. Overview & Architecture](#1-overview--architecture)
  - [High-Level Design (HLD)](#high-level-design-hld)
  - [Detailed Request Flow (3-Tier Pipeline)](#detailed-request-flow-3-tier-pipeline)
- [2. Prerequisites](#2-prerequisites)
- [3. Install, Configure, Migrate, Run & Test](#3-install-configure-migrate-run--test)
- [4. API Reference & `curl` Examples](#4-api-reference--curl-examples)
- [5. Database Schema & Indexes](#5-database-schema--indexes)
- [6. Status Transition Rules](#6-status-transition-rules)
- [7. Assumptions](#7-assumptions)
- [8. Trade-offs & Limitations](#8-trade-offs--limitations)
- [9. Observability](#9-observability)
- [10. Project Structure & Troubleshooting](#10-project-structure--troubleshooting)
- [Community & Code of Conduct](#community--code-of-conduct)

---

## 1. Overview & Architecture

Providers send delivery-status webhook events (`SENT`, `DELIVERED`, `READ`, `FAILED`) that may be retried, duplicated, arrive concurrently, or arrive out of order.

**Guiding Principles**
- **PostgreSQL is the single source of truth:** Nothing is acknowledged before it is committed (`INSERT ... ON CONFLICT (event_id) DO NOTHING`).
- **Redis is a delivery and throttling mechanism only:** Wiping Redis loses no committed data; a repeatable sweeper (`webhook:sweep-pending`) re-enqueues stuck `PENDING` events (inbox/outbox pattern).
- **Strict 3-Tier Layering:**
  - **Controller:** HTTP transport, parameter extraction, `ApiResponse` formatting.
  - **Service:** Domain invariants, status transition rules, ULID generation, payload hashing, transaction boundaries, typed `AppError` subclasses.
  - **Repository:** SQL/Knex queries, row locking (`SELECT ... FOR UPDATE`), `ON CONFLICT` upserts, tenant isolation (`WHERE tenant_id = ?`).

### High-Level Design (HLD)

```mermaid
flowchart LR
  subgraph Clients["External Clients"]
    TC["Tenant Client (x-tenant-id)"]
    PR["Messaging Provider (x-webhook-secret)"]
    PM["Prometheus Scraper"]
  end

  subgraph ApiTier["API Service (:4000)"]
    MW["Middleware Pipeline (Helmet, CORS, X-Request-Id, Pino, Rate Limit)"]
    MSG["Messages Module (Controller -> Service -> Repo)"]
    WH["Webhooks Module (Secret Check -> Zod -> Service -> Repo)"]
    OBS["Health & Docs (/health, /metrics, /docs)"]
  end

  subgraph DataTier["Persistence & Messaging"]
    PG[("PostgreSQL 16 (messages, webhook_events)")]
    RD[("Redis 7.2 (BullMQ Queue, DLQ, Rate Limit Buckets)")]
  end

  subgraph WorkerTier["Standalone Worker Service (:9091)"]
    WK["BullMQ Worker (Concurrency 5, Retry/Backoff)"]
    SW["Pending Sweeper (webhook:sweep-pending)"]
    DLQ["Dead-Letter Queue (app-tasks-dlq)"]
    WM["Worker Metrics (/metrics)"]
  end

  TC -->|"POST/GET /api/v1/messages & /conversations"| MW
  PR -->|"POST /api/v1/webhooks/provider"| MW
  MW --> MSG
  MW --> WH
  MW --> OBS

  MW <-->|"Lua Token Bucket"| RD
  MSG -->|"INSERT / Keyset SELECT (tenant scoped)"| PG
  WH -->|"INSERT ON CONFLICT DO NOTHING (Ack Point)"| PG
  WH -->|"Enqueue webhook:process-event (Fail-Fast)"| RD

  RD -->|"Consume Job"| WK
  WK -->|"TX: SELECT FOR UPDATE + Rank Transition"| PG
  WK -->|"Exhausted Retries"| DLQ
  DLQ --> RD
  SW -->|"Scan Stuck PENDING Rows"| PG
  SW -->|"Re-enqueue Job"| RD

  PM -->|"GET /metrics"| OBS
  PM -->|"GET /metrics"| WM
```

### Detailed Request Flow (3-Tier Pipeline)

```text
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
│ • Monotonic ULID ID generation        │   │ • Lookup message (404 if unknown) │
│ • Insert message (status: QUEUED)     │   │ • Compute canonical SHA-256 hash  │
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
                                              │ SELECT webhook_event & message FOR UPDATE
             ┌──────────────┐   BullMQ Job    │ Apply rank transition rules
             │    Redis     ├────────────────►│ Update message (version + 1) & event
             │ Queue & Rate │                 │ COMMIT (retry/backoff -> DLQ)
             │   Limiter    │◄────────────────┤
             └──────────────┘  Sweeper Job    │
                             (stuck PENDING)  │
```

---

## 2. Prerequisites

- **Node.js** `22+`
- **Docker** & **Docker Compose** (for PostgreSQL 16, Redis 7.2, and Testcontainers integration tests)

---

## 3. Install, Configure, Migrate, Run & Test

### Install & Configure

```bash
# 1. Install dependencies
npm install

# 2. Create local environment file from placeholders
cp .env.example .env
```

### Docker Compose (Recommended)

```bash
# Start Postgres, Redis, run migrations automatically, and boot API + Worker containers
docker compose up -d --build
```

The Compose stack executes `node dist/database/migrate.js` before starting `api` (`:4000`) and `worker` (metrics on `:9091` inside the Docker network).

### Local Development & Production Commands

```bash
# Run database migrations (development via tsx)
npm run migrate

# Run database migrations (production build)
npm run migrate:prod

# Roll back the last migration batch
npm run migrate:rollback

# Start API and standalone Worker in dev watch mode
npm run dev
npm run dev:worker

# Build production bundle (dist/server.js, dist/worker.js, dist/database/migrate.js)
npm run build

# Start built server and worker
npm start
npm run start:worker

# Typecheck, lint, and run tests
npm run typecheck
npm run lint
npm test
npm run test:watch
npm run test:coverage
```

---

## 4. API Reference & `curl` Examples

All success responses use the `ApiResponse` envelope (`success`, `statusCode`, `message`, `data`, optional `meta`, `timestamp`). Errors return `success: false`, `statusCode`, `message`, `errorCode`, optional `errors`, and the `X-Request-Id` response header.

| Endpoint | Method | Success | Error Responses |
| :--- | :--- | :--- | :--- |
| `/api/v1/messages` | `POST` | `201` created message (`QUEUED`) | `400` validation / missing tenant, `403` `TENANT_MISMATCH`, `413` payload too large, `429` rate limit |
| `/api/v1/messages/:messageId` | `GET` | `200` message details & timestamps | `400` invalid ULID / tenant, `404` unknown or cross-tenant, `429` rate limit |
| `/api/v1/conversations/:conversationId/messages` | `GET` | `200` array + `meta` (`nextCursor`, `hasMore`) | `400` invalid cursor/limit/tenant, `404` unknown or cross-tenant, `429` rate limit |
| `/api/v1/webhooks/provider` | `POST` | `202` accepted, `200` duplicate | `400` validation, `403` `INVALID_WEBHOOK_SECRET`, `404` unknown message, `409` `WEBHOOK_PAYLOAD_CONFLICT`, `413` payload too large, `429` rate limit |
| `/health`, `/healthz` | `GET` | `200` (`healthy` or `degraded`) | `503` when database is down (`unhealthy`) |
| `/livez` | `GET` | `200` `{ status: "alive" }` | — |
| `/readyz` | `GET` | `200` ready | `503` (`NOT_READY`) when database is down |
| `/metrics` | `GET` | `200` Prometheus text exposition | — |
| `/docs`, `/api-docs`, `/openapi.yaml` | `GET` | `200` Stoplight Elements UI / YAML | `404` if `openapi.yaml` missing |

### 1. Create a Message (`201 Created`)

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

Sample `201 Created` response:

```json
{
  "success": true,
  "statusCode": 201,
  "message": "Message queued successfully",
  "data": {
    "id": "01JAH9Z8R2M7K4P6Q9W3X5Y1B2",
    "tenantId": "tenant-a",
    "conversationId": "conv-100",
    "to": "+919876543210",
    "text": "Your Order has shipped",
    "status": "QUEUED",
    "createdAt": "2026-10-16T08:25:00.123Z",
    "sentAt": null,
    "deliveredAt": null,
    "readAt": null,
    "failedAt": null,
    "updatedAt": "2026-10-16T08:25:00.123Z",
    "version": 1
  },
  "timestamp": "2026-10-16T08:25:00.125Z"
}
```

### 2. Get Message Details & Cross-Tenant Non-Leakage (`404`)

```bash
# Same tenant -> 200 OK
curl -i http://localhost:4000/api/v1/messages/<messageId> \
  -H "x-tenant-id: tenant-a"

# Different tenant -> 404 Not Found (never 403)
curl -i http://localhost:4000/api/v1/messages/<messageId> \
  -H "x-tenant-id: tenant-b"
```

Sample `404 Not Found` response:

```json
{
  "success": false,
  "statusCode": 404,
  "message": "Message '01JAH9Z8R2M7K4P6Q9W3X5Y1B2' was not found",
  "errorCode": "NOT_FOUND",
  "timestamp": "2026-10-16T08:26:00.000Z"
}
```

### 3. List Conversation History (Cursor Pagination)

```bash
curl -i "http://localhost:4000/api/v1/conversations/conv-100/messages?limit=20" \
  -H "x-tenant-id: tenant-a"

# Next page using meta.nextCursor
curl -i "http://localhost:4000/api/v1/conversations/conv-100/messages?limit=20&cursor=<nextCursor>" \
  -H "x-tenant-id: tenant-a"
```

Sample `200 OK` response:

```json
{
  "success": true,
  "statusCode": 200,
  "message": "Conversation messages retrieved successfully",
  "data": [
    {
      "id": "01JAH9Z8R2M7K4P6Q9W3X5Y1B2",
      "tenantId": "tenant-a",
      "conversationId": "conv-100",
      "to": "+919876543210",
      "text": "Your Order has shipped",
      "status": "READ",
      "createdAt": "2026-10-16T08:25:00.123Z",
      "sentAt": "2026-10-16T08:25:05.000Z",
      "deliveredAt": "2026-10-16T08:30:00.000Z",
      "readAt": "2026-10-16T08:35:00.000Z",
      "failedAt": null,
      "updatedAt": "2026-10-16T08:35:00.100Z",
      "version": 4
    }
  ],
  "meta": {
    "nextCursor": "eyJjcmVhdGVkQXQiOiIyMDI2LTEwLTE2VDA4OjI1OjAwLjEyM1oiLCJpZCI6IjAxSkFIOVo4UjJNN0s0UDZROVc3WDVZMUJCIiB9",
    "hasMore": true
  },
  "timestamp": "2026-10-16T08:36:00.000Z"
}
```

### 4. Send Provider Webhook Event (`202 Accepted`)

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

*(Note: `messageId` is validated as a 26-character monotonic ULID matching the `id` returned by `POST /api/v1/messages`.)*

Sample `202 Accepted` response:

```json
{
  "success": true,
  "statusCode": 202,
  "message": "Webhook event accepted for processing",
  "data": {
    "eventId": "evt-001",
    "messageId": "01JAH9Z8R2M7K4P6Q9W3X5Y1B2",
    "status": "DELIVERED",
    "state": "PENDING",
    "duplicate": false
  },
  "timestamp": "2026-10-16T08:30:00.050Z"
}
```

### 5. Duplicate (`200 OK`) & Conflicting Payload (`409 Conflict`) Demo

```bash
# Re-sending identical evt-001 returns 200 OK with data.duplicate: true (no re-application)
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-001",
    "messageId": "<messageId>",
    "status": "DELIVERED",
    "occurredAt": "2026-10-16T08:30:00.000Z"
  }'

# Re-using evt-001 with a different payload returns 409 Conflict (WEBHOOK_PAYLOAD_CONFLICT)
curl -i -X POST http://localhost:4000/api/v1/webhooks/provider \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "evt-001",
    "messageId": "<messageId>",
    "status": "READ",
    "occurredAt": "2026-10-16T08:35:00.000Z"
  }'
```

Sample `200 OK` (duplicate) and `409 Conflict` responses:

```json
{
  "success": true,
  "statusCode": 200,
  "message": "Duplicate webhook event acknowledged",
  "data": {
    "eventId": "evt-001",
    "messageId": "01JAH9Z8R2M7K4P6Q9W3X5Y1B2",
    "status": "DELIVERED",
    "state": "PROCESSED",
    "result": "APPLIED",
    "duplicate": true
  },
  "timestamp": "2026-10-16T08:30:05.000Z"
}
```

```json
{
  "success": false,
  "statusCode": 409,
  "message": "Event 'evt-001' already exists with a different payload",
  "errorCode": "WEBHOOK_PAYLOAD_CONFLICT",
  "timestamp": "2026-10-16T08:35:01.000Z"
}
```

### 6. Out-of-Order Webhook Demo (`READ` followed by `SENT`)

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

# 2) Late SENT arrives after READ -> message stays READ, event recorded as IGNORED_STALE, sent_at backfilled once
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

### `messages` (`202612190001_create_messages.ts`)

| Column | Type / Notes |
| :--- | :--- |
| `id` | `VARCHAR(26)` ULID (Primary Key) |
| `tenant_id` | `VARCHAR(128)` NOT NULL — tenant identifier scoped in all reads |
| `conversation_id` | `VARCHAR(128)` NOT NULL — conversation identifier |
| `to_number` | `VARCHAR(32)` NOT NULL — E.164 recipient phone number |
| `body` | `TEXT` NOT NULL — message text |
| `status` | `VARCHAR(20)` CHECK (`QUEUED`, `SENT`, `DELIVERED`, `READ`, `FAILED`) |
| `created_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, `updated_at` | `TIMESTAMPTZ(3)` UTC timestamps (millisecond precision matching JS `Date`/cursor strings; status timestamps set once via `COALESCE`) |
| `version` | `INTEGER` NOT NULL DEFAULT `1` — incremented on every status update (optimistic concurrency) |

**Indexes:**
- `idx_messages_tenant_conv_created_id` on `(tenant_id, conversation_id, created_at, id)` — stable keyset cursor pagination
- `idx_messages_tenant_id` on `(tenant_id, id)` — tenant-scoped message lookup

### `webhook_events` (`202612190002_create_webhook_events.ts`)

| Column | Type / Notes |
| :--- | :--- |
| `id` | `BIGSERIAL` Primary Key |
| `event_id` | `VARCHAR(128)` NOT NULL UNIQUE (`uq_webhook_events_event_id`) |
| `message_id` | `VARCHAR(26)` NOT NULL REFERENCES `messages(id)` ON DELETE CASCADE |
| `status` | `VARCHAR(20)` CHECK (`SENT`, `DELIVERED`, `READ`, `FAILED`) |
| `occurred_at` | `TIMESTAMPTZ` NOT NULL — provider event timestamp |
| `received_at` | `TIMESTAMPTZ` NOT NULL DEFAULT `now()` — ingestion timestamp |
| `payload_hash` | `VARCHAR(64)` NOT NULL — SHA-256 hex digest of canonical payload (`409` conflict detection) |
| `state` | `VARCHAR(20)` CHECK (`PENDING`, `PROCESSING`, `PROCESSED`, `DEAD`) |
| `result` | `VARCHAR(40)` CHECK NULL or (`APPLIED`, `IGNORED_STALE`, `IGNORED_INVALID_TRANSITION`) |
| `attempts`, `last_error`, `processed_at` | Retry counter, truncated error text, and `TIMESTAMPTZ` completion timestamp |

**Indexes:**
- `uq_webhook_events_event_id` unique constraint on `(event_id)` — atomic deduplication via `INSERT ... ON CONFLICT (event_id) DO NOTHING`
- `idx_webhook_events_state_received_at` on `(state, received_at)` — pending-event sweeper scan
- `idx_webhook_events_message_id` on `(message_id)` — foreign-key join/cascade lookup

---

## 6. Status Transition Rules

Ordering uses **status rank**, never `occurredAt`. `occurredAt` only populates status timestamp columns once (`COALESCE`), so a late `SENT` event backfills `sent_at` (if `NULL`) without regressing the message's status.

| Current Status (Rank) | Incoming `SENT` (1) | Incoming `DELIVERED` (2) | Incoming `READ` (3) | Incoming `FAILED` (Terminal) |
| :--- | :--- | :--- | :--- | :--- |
| **`QUEUED` (0)** | `APPLIED` -> `SENT` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| **`SENT` (1)** | `IGNORED_STALE` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| **`DELIVERED` (2)** | `IGNORED_STALE` | `IGNORED_STALE` | `APPLIED` -> `READ` | `IGNORED_INVALID_TRANSITION` |
| **`READ` (3)** | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_INVALID_TRANSITION` |
| **`FAILED` (Terminal)** | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_STALE` |

---

## 7. Assumptions

- **Tenant Authentication (`x-tenant-id`):** For this assignment, the `x-tenant-id` header represents the authenticated tenant (in production, tenant identity would be extracted from a verified JWT claim or API key alongside PostgreSQL Row-Level Security).
- **Header vs. Body Tenant Consistency:** On `POST /api/v1/messages`, if body `tenantId` differs from `x-tenant-id`, the API rejects the request with `403 Forbidden` (`TENANT_MISMATCH`).
- **Cross-Tenant Reads Return `404`:** Querying a message or conversation belonging to another tenant returns `404 Not Found` (never `403`) so resource existence is never leaked across tenants.
- **Webhook Tenancy & Auth:** External providers do not send `x-tenant-id`. Tenant identity is derived from the referenced `messageId` (unknown `messageId` returns `404` and stores nothing). The webhook endpoint supports an optional constant-time shared secret check via `x-webhook-secret` (`WEBHOOK_SECRET` env var; empty disables the check).

---

## 8. Trade-offs & Limitations

- **Eventual Consistency (`202 Accepted`):** `POST /api/v1/webhooks/provider` commits the event to `webhook_events` (`PENDING`) and returns `202` before the BullMQ worker updates `messages`. A `GET /api/v1/messages/:id` immediately after `202` may briefly reflect the previous status until the worker transaction commits.
- **Single-Region PostgreSQL:** Simplifies ACID transactions (`SELECT ... FOR UPDATE`) and global `event_id` uniqueness, whereas multi-region/high-throughput production workloads would partition by `messageId`/`tenantId`, stream via a partitioned broker (Kafka/SQS), and publish via CDC outbox (see [docs/DESIGN.md](./docs/DESIGN.md#6-production--scale-considerations)).
- **Redis Outage Behavior:** If Redis is temporarily unreachable, the producer fails fast (`enableOfflineQueue: false`, `1000ms` timeout), webhook events remain committed in `webhook_events` (`PENDING`), and the repeatable sweeper (`webhook:sweep-pending`) re-enqueues them once Redis recovers. The token-bucket rate limiter automatically falls back to an in-memory per-process bucket.

---

## 9. Observability

- **Structured Logging (Pino):** Every request and log entry includes `X-Request-Id` (`req.id`), echoed in HTTP response headers.
- **PII & Secret Redaction:** Pino redacts `authorization`, `cookie`, `x-webhook-secret`, message `text`/`body`, and phone fields (`to`, `toNumber`, `to_number`), and `maskPhoneNumber` (`src/shared/utils/mask.ts`) formats numbers like `+91******3210` when logged explicitly.
- **Prometheus Metrics (`GET /metrics` on API `:4000` and Worker `:9091`):**
  - `webhook_events_received_total{outcome}` (`accepted`, `duplicate`, `conflict`, `unknown_message`, `invalid_secret`)
  - `webhook_events_processed_total{result}` (`APPLIED`, `IGNORED_STALE`, `IGNORED_INVALID_TRANSITION`)
  - `webhook_events_failed_total{dead}` (`true`, `false`)
  - `webhook_queue_depth{state}` (`waiting`, `active`, `delayed`, `failed`, `dlq`)
  - `webhook_processing_duration_seconds{result}` (Histogram)
  - `http_request_duration_seconds{method,route,status_code}` (Histogram)
  - Default Node.js process metrics via `collectDefaultMetrics`.

---

## 10. Project Structure & Troubleshooting

### Project Structure

```text
.
├── .github/workflows/ci.yml             # CI pipeline (typecheck, lint, build, test, compose smoke)
├── docs/DESIGN.md                       # Architecture & production design document
├── src/
│   ├── @types/express.d.ts              # Express Request augmentation (id, tenantId)
│   ├── config/                          # env, database (Knex), redis, logger, cors
│   ├── constants/http-status.ts         # HTTP status constants
│   ├── database/
│   │   ├── migrations/                  # 202612190001_create_messages, 202612190002_create_webhook_events
│   │   └── migrate.ts                   # CLI & programmatic migration runner
│   ├── docs/stoplight.ts                # OpenAPI YAML & Stoplight Elements UI handlers
│   ├── errors/                          # AppError hierarchy
│   ├── middlewares/                     # tenant, request-id, request-logger, validate, rate-limiter, error
│   ├── modules/
│   │   ├── health/                      # /health, /healthz, /livez, /readyz
│   │   ├── messages/                    # route, controller, service, repository, schema
│   │   ├── metrics/                     # Prometheus /metrics endpoint & registry
│   │   └── webhooks/                    # route, controller, service, repository, schema, transitions.ts
│   ├── routes/                          # index.ts, v1.routes.ts
│   ├── shared/
│   │   ├── jobs/                        # dispatcher, registry, worker, sweeper, handlers/webhook-event.handler.ts
│   │   ├── rate-limit/                  # token-bucket.ts, redis-lua.ts, memory-store.ts
│   │   └── utils/                       # api-response, async-handler, cursor, date.util, hash, mask, ulid
│   ├── app.ts                           # Express middleware stack
│   ├── server.ts                        # HTTP server & graceful shutdown
│   └── worker.ts                        # Standalone BullMQ worker & metrics HTTP server (:9091)
├── tests/
│   ├── helpers/testcontainers.ts        # Postgres 16 & Redis 7.2 Testcontainers harness
│   ├── integration/                     # API, persistence, concurrency, rate-limit, metrics, log-safety tests
│   └── unit/                            # transitions, cursor, token-bucket, mask, hash, sweeper, service tests
├── Dockerfile                           # Multi-stage Node 22 Alpine build
├── docker-compose.yml                   # migrate, api, worker, postgres, redis
├── openapi.yaml                         # OpenAPI 3.0.0 specification
├── postman_collection.json              # Postman Collection v2.1.0
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### Troubleshooting

- **Database health check returns `503`:** Ensure PostgreSQL is running (`docker compose up -d postgres`), verify `DATABASE_URL` or `POSTGRES_*` env vars, and confirm `npm run migrate` has run.
- **Redis disabled in local dev:** Set `REDIS_ENABLED=false` in `.env` to run the job dispatcher and rate limiter in async in-memory fallback mode without a local Redis server.
- **macOS Docker credential helper `PATH` error in Testcontainers (`docker-credential-desktop` not found):** On macOS with Docker Desktop, Testcontainers spawns Docker CLI helpers that may fail if `/Applications/Docker.app/Contents/Resources/bin` is missing from `PATH`. Run tests with:
  ```bash
  PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH" npm test
  ```
- **TypeScript / Test checks fail before install:** Run `npm install` first so `node_modules` (TypeScript, ESLint, Vitest) is present.

---

## Community & Code of Conduct

Please review [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) before contributing.
