# System Design & Architecture Notes

This document describes the core architectural guarantees, data consistency mechanics, concurrency controls, and production scaling roadmap for the **Multi-Tenant Messaging Webhook API**.

---

## 1. Idempotency

Webhook providers frequently retry deliveries on network timeouts, `5xx` responses, or ambiguous connections, and may deliver duplicate webhooks concurrently.

### 1.1 Database-Enforced Deduplication (`INSERT ... ON CONFLICT DO NOTHING`)
- The `webhook_events` table defines a unique constraint `uq_webhook_events_event_id` on `event_id` (`VARCHAR(128)`).
- On `POST /api/v1/webhooks/provider`, `WebhooksRepository.insertInboxEvent` executes:
  ```sql
  INSERT INTO webhook_events (event_id, message_id, status, occurred_at, payload_hash, state, attempts)
  VALUES ($1, $2, $3, $4, $5, 'PENDING', 0)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING *;
  ```
- Under concurrent identical requests (e.g., simultaneous `Promise.all` webhook deliveries), PostgreSQL guarantees exactly one transaction inserts the row and receives `RETURNING *`; all racing transactions receive `0` rows.

### 1.2 Canonical SHA-256 `payload_hash` (`200 OK` vs `409 Conflict`)
- Before inserting, `computeWebhookPayloadHash` (`src/shared/utils/hash.ts`) serializes a canonical JSON object with normalized key order and ISO-8601 UTC timestamp (`new Date(payload.occurredAt).toISOString()`):
  ```json
  { "eventId": "...", "messageId": "...", "status": "...", "occurredAt": "..." }
  ```
  and computes its SHA-256 hex digest (`VARCHAR(64)`).
- When `ON CONFLICT DO NOTHING` returns no row, the service fetches the existing `webhook_events` row by `event_id`:
  - **Matching `payload_hash`:** Returns **`200 OK`** with `duplicate: true`, the existing `state`, and `result`. No new BullMQ job is enqueued and no message mutation occurs.
  - **Mismatched `payload_hash`:** Throws `ConflictError` (**`409 Conflict`**, `errorCode: 'WEBHOOK_PAYLOAD_CONFLICT'`), protecting against accidental or malicious `eventId` reuse with altered status/message/timestamp semantics.

### 1.3 Idempotent Worker Execution
- Even if a BullMQ job is queued twice (for instance, when the pending-event sweeper overlaps with a slow initial dispatch) or retried after a post-commit worker disconnect, `WebhooksService.processWebhookEvent` locks the `webhook_events` row with `SELECT ... FOR UPDATE` and checks:
  ```ts
  if (event.state === 'PROCESSED') {
    return null;
  }
  ```
- Already-processed events exit immediately without re-evaluating transitions or touching `messages`.

---

## 2. Status Transitions

### 2.1 Rank-Based State Machine (`src/modules/webhooks/transitions.ts`)
Progressive statuses are ordered by strict numeric rank rather than wall-clock timestamps:

```text
QUEUED (0)  <  SENT (1)  <  DELIVERED (2)  <  READ (3)
```

| Current Status | Incoming `SENT` (1) | Incoming `DELIVERED` (2) | Incoming `READ` (3) | Incoming `FAILED` |
| :--- | :--- | :--- | :--- | :--- |
| **`QUEUED` (0)** | `APPLIED` -> `SENT` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| **`SENT` (1)** | `IGNORED_STALE` | `APPLIED` -> `DELIVERED` | `APPLIED` -> `READ` | `APPLIED` -> `FAILED` |
| **`DELIVERED` (2)** | `IGNORED_STALE` | `IGNORED_STALE` | `APPLIED` -> `READ` | `IGNORED_INVALID_TRANSITION` |
| **`READ` (3)** | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_STALE` | `IGNORED_INVALID_TRANSITION` |
| **`FAILED`** | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_INVALID_TRANSITION` | `IGNORED_STALE` |

### 2.2 Rules & Rationale
- **Forward Skipping Allowed:** A message in `QUEUED` can transition directly to `DELIVERED` or `READ` if an intermediate `SENT` webhook was dropped or delayed by the provider.
- **`FAILED` Terminal Semantics:** `FAILED` can only be applied from `QUEUED` or `SENT`. Once `DELIVERED` or `READ` is reached, a late `FAILED` webhook is recorded as `IGNORED_INVALID_TRANSITION`. Once `FAILED`, any subsequent non-`FAILED` event is `IGNORED_INVALID_TRANSITION` and a duplicate/subsequent `FAILED` is `IGNORED_STALE`.
- **Why Rank Beats `occurredAt`:** External messaging gateways experience clock skew, batching delays, and multi-hop retries. Ordering transitions by `occurredAt` could regress a message from `READ` back to `SENT` or let a skewed provider clock override known terminal delivery state. Status rank guarantees monotonic forward business progression.
- **Single-Set Timestamps via `COALESCE`:** `WebhooksRepository.updateMessageOnTransition` updates the status-specific timestamp column (`sent_at`, `delivered_at`, `read_at`, `failed_at`) with:
  ```sql
  sent_at = COALESCE(sent_at, $occurredAt)
  ```
  When an out-of-order stale progressive event arrives (e.g., `SENT` after `READ`), `status` and `version` remain unchanged, `webhook_events.result` is stored as `IGNORED_STALE`, and `sent_at` is backfilled once if it was `NULL`.
- **`TIMESTAMPTZ(3)` Millisecond Alignment for Keyset Cursor Pagination:** All `messages` timestamp columns (`created_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, `updated_at`) use PostgreSQL `TIMESTAMPTZ(3)`. JavaScript `Date` and ISO-8601 cursor strings operate at millisecond resolution; storing microsecond precision (`TIMESTAMPTZ(6)`) would cause `(created_at, id) > (?, ?)` keyset comparisons against base64url-encoded millisecond cursors to drift at sub-millisecond boundaries, risking skipped or duplicated messages across pages.

---

## 3. Tenant Isolation

### 3.1 Authentication Assumption & Validation
- Every message and conversation endpoint mounts `tenantMiddleware` (`src/middlewares/tenant.middleware.ts`), which treats the `x-tenant-id` HTTP header as the authenticated tenant context.
- Header validation rejects missing values (`400 MISSING_TENANT_ID`), repeated headers (`400 INVALID_TENANT_ID`), or characters outside `/^[a-zA-Z0-9._-]{1,128}$/` (`400 INVALID_TENANT_ID`).

### 3.2 Query Scoping & Non-Leakage Policy
- **Body vs Header Consistency (`403 TENANT_MISMATCH`):** On `POST /api/v1/messages`, `MessagesService.createMessage` compares `dto.tenantId` against `req.tenantId`. Any mismatch throws `ForbiddenError` (`403`, `errorCode: 'TENANT_MISMATCH'`).
- **Repository Scoping:** `MessagesRepository.findByIdForTenant` and `listConversationMessages` unconditionally include `WHERE tenant_id = ?`.
- **Non-Leakage `404` Policy:** `GET /api/v1/messages/:messageId` and `GET /api/v1/conversations/:conversationId/messages` (when the initial un-cursored page returns 0 rows) return **`404 NOT_FOUND`** rather than `403` when accessing resources belonging to another tenant, preventing cross-tenant resource enumeration.

### 3.3 Provider Webhook Tenant Derivation
- External messaging providers do not supply `x-tenant-id`. Instead:
  1. Optional constant-time (`crypto.timingSafeEqual`) verification of `x-webhook-secret` against `env.WEBHOOK_SECRET` runs first (`403 INVALID_WEBHOOK_SECRET` on mismatch when configured).
  2. `WebhooksService.ingestProviderWebhook` resolves the target `messages` row by `dto.messageId` (`404 NOT_FOUND` if unknown, storing nothing) and derives `tenant_id` from the persisted message record.

### 3.4 Production Hardening Path
- Replace the raw `x-tenant-id` header trust boundary with a verified JWT claim (`sub` / `tenant_id`) or API-gateway-issued mTLS/API-key mapping.
- Enable **PostgreSQL Row-Level Security (RLS)** on `messages` (and tenant-annotated `webhook_events`) with `SET LOCAL app.current_tenant_id = $tenantId` per transaction so even a developer bug omitting `WHERE tenant_id = ?` cannot read or mutate another tenant's rows.

---

## 4. Durability & Ack Semantics

### 4.1 Inbox / Outbox Pattern
- PostgreSQL 16 is the single source of truth; Redis is strictly an acceleration/delivery and rate-limiting layer.
- During `POST /api/v1/webhooks/provider`:
  1. The API validates the payload and verifies `messageId` exists.
  2. It inserts the event into `webhook_events` with `state = 'PENDING'`.
  3. **This database commit is the durability acknowledgement point.** Only after PostgreSQL commits does the API attempt to enqueue the BullMQ job (`webhook:process-event` with `jobId: 'webhook-' + eventId`) and return `202 Accepted`.

### 4.2 Fail-Fast Redis Producer & Sweeper Recovery
- `RedisManager.getProducerConnectionOptions()` configures `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`, and `JobDispatcher.dispatch` wraps Redis/BullMQ calls in a `1000ms` timeout (`REDIS_OP_TIMEOUT_MS = 1000`). If Redis is down or unreachable, enqueue fails fast within 1 second instead of blocking Node.js HTTP request threads.
- When immediate BullMQ enqueue fails, `WebhooksService.ingestProviderWebhook` logs a warning and still returns `202 Accepted` because the `PENDING` row is durably committed in PostgreSQL.
- The worker registers a repeatable BullMQ scheduler job (`webhook:sweep-pending`, running every `WEBHOOK_SWEEPER_INTERVAL_MS`, default `15000ms`) that queries `webhook_events` via `idx_webhook_events_state_received_at` (`WebhooksRepository.findStuckPendingEvents`, using `cutoff = new Date(Date.now() - minAgeMs)`):
  ```sql
  SELECT * FROM webhook_events
  WHERE state = 'PENDING' AND received_at <= ?
  ORDER BY received_at ASC
  LIMIT 100;
  ```
  (default `WEBHOOK_SWEEPER_MIN_AGE_MS = 5000`) and re-enqueues stuck events using the deterministic `jobId` (`webhook-<eventId>`).

### 4.3 Redis / Worker Outage Behavior & Dead-Letter Queue (DLQ)
- **Worker down, Redis up:** Webhook events are persisted in PostgreSQL (`PENDING`) and buffered in Redis (`app-tasks` queue); the standalone worker drains the backlog on restart.
- **Redis down or flushed:** Committed `messages` and `webhook_events` remain intact in PostgreSQL. New webhooks still return `202 Accepted` and wait in `PENDING`. Once Redis recovers, the sweeper re-enqueues every un-processed `PENDING` event.
- **Retries & DLQ:** Transient worker failures retry with exponential backoff (`WEBHOOK_MAX_ATTEMPTS` default `3`, `WEBHOOK_BACKOFF_MS` default `1000`). When `attempt >= maxAttempts`, `WebhooksService.processWebhookEvent` marks `webhook_events.state = 'DEAD'` with `last_error` and pushes the job payload onto the `app-tasks-dlq` queue.

---

## 5. Concurrency

Concurrent webhooks for the same `messageId` (e.g., `SENT` and `DELIVERED` processed simultaneously by BullMQ worker concurrency `5` or multiple worker replicas) must never suffer lost updates or out-of-order regressions.

1. **Pessimistic Row Locking (`SELECT ... FOR UPDATE`):** Inside `WebhooksRepository.withTransaction`, the worker acquires an exclusive row lock on `webhook_events` (`findByEventIdForUpdate`) and then on `messages` (`findMessageForUpdate`). Competing transactions targeting the same `message_id` block until the active transaction commits or rolls back, guaranteeing serialized evaluation of `evaluateTransition`.
2. **Optimistic Concurrency Guard (`version`):** Every `messages` row carries an integer `version` initialized to `1`. Status-changing updates set `version = expectedVersion + 1` with `WHERE id = $messageId AND version = $expectedVersion`. If `updatedRows !== 1`, the service throws `ConflictError` (`CONCURRENCY_CONFLICT`), rolling back the transaction and triggering a safe BullMQ retry.

---

## 6. Production & Scale Considerations

To scale from a single-region stack to high-throughput multi-region production workloads:

1. **Partitioned Message Broker (Kafka / SQS FIFO):** Replace Redis/BullMQ with Apache Kafka (partitioned by `messageId`) or Amazon SQS FIFO (`MessageGroupId = messageId`). Partitioning by `messageId` preserves strict per-message ordering without cross-node distributed locks while scaling consumer throughput linearly across partitions.
2. **Distributed / Sharded PostgreSQL:** Partition `messages` and `webhook_events` by `tenant_id` (or hash of `message_id`) using PostgreSQL declarative partitioning or Citus, and route `GET /api/v1/conversations/:conversationId/messages` reads to low-lag read replicas.
3. **CDC Outbox (Debezium):** At high event rates, periodic `SELECT ... WHERE state = 'PENDING'` polling creates unnecessary index pressure. Streaming `webhook_events` inserts from PostgreSQL's Write-Ahead Log (WAL) via Debezium into Kafka eliminates dual-write races and polling lag.
4. **DLQ Replay Tooling:** Provide an operational CLI/admin runbook to inspect `webhook_events WHERE state = 'DEAD'` alongside `app-tasks-dlq` payloads, diagnose root causes (`last_error`), reset `state = 'PENDING'`, and re-dispatch into the idempotent worker pipeline.
5. **Edge Rate Limiting:** Enforce tenant and IP token-bucket limits at the API Gateway / Envoy / NGINX / Cloudflare layer before traffic reaches Node.js worker pools, keeping the application Redis Lua limiter as a secondary safeguard.
6. **Distributed Tracing & Alerting:**
   - Propagate W3C `traceparent` and `X-Request-Id` across HTTP ingress, BullMQ job payloads, worker spans, and PostgreSQL queries via OpenTelemetry.
   - Configure Prometheus/Alertmanager alerts on:
     - `webhook_queue_depth{state="dlq"} > 0` (dead-lettered events requiring investigation)
     - `webhook_events_failed_total{dead="true"}` rate increases
     - Sustained growth in `webhook_queue_depth{state="waiting"}` or `delayed` (consumer lag)
     - Elevated p99 `webhook_processing_duration_seconds` or `http_request_duration_seconds`
