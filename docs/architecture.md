# Relay Architecture & Engineering Decisions

Relay is a multi-tenant webhook delivery engine built with **Node.js, Express, TypeScript, PostgreSQL (Drizzle ORM), Redis, and BullMQ**.

This document explains the core architectural decisions behind Relay and how the system guarantees reliability under failures.

---

## System Overview

```text
Customer App (MyFinance)
   │
   │ POST /api/v1/events (Bearer rl_live_...)
   ▼
Relay API Process (src/server.ts)
   ├── 1. Authenticate API key via SHA-256 hash lookup
   ├── 2. Validate event schema with Zod
   ├── 3. Atomic PostgreSQL Transaction:
   │      • Insert event (deduped via ON CONFLICT DO NOTHING on client_id + idempotency_key)
   │      • Find enabled client endpoints subscribed to event_type
   │      • Insert one `pending` delivery record per matching endpoint
   ├── 4. Enqueue `{ deliveryId }` jobs into BullMQ (Redis)
   └── 5. Return `202 Accepted` immediately
            │
            ▼
BullMQ Queue in Redis ("delivery")
            │
            ▼
Relay Worker Process (src/worker.ts)
   ├── Delivery Worker (src/workers/delivery.worker.ts)
   │      • Atomically claim delivery (`status -> 'processing'`)
   │      • Load event & endpoint from PostgreSQL
   │      • Serialize envelope & sign with HMAC-SHA256 (`signingSecret`)
   │      • Send HTTP POST (10s timeout, redirects disabled)
   │      • Record attempt in `delivery_attempts` & increment `attempt_count`
   │      • Transition to `success`, `retrying` (with exponential backoff), or `failed`
   │
   └── Recovery Worker (src/workers/recovery.worker.ts)
          • Every 60s: rescue stale `processing` deliveries (> 5m) from crashed workers
          • Every 60s: enqueue missed `pending`/`retrying` deliveries (> 30s overdue) after Redis outages
```

---

## 1. Why PostgreSQL Is the Source of Truth

Relay separates **durable state (PostgreSQL)** from **ephemeral scheduling (Redis)**:

1. **Separated Entities (`events` vs. `deliveries` vs. `delivery_attempts`)**:
   - **`events`**: Immutable record of something that happened in a customer's system (`payment.successful`).
   - **`deliveries`**: The current state machine (`pending`, `processing`, `retrying`, `success`, `failed`) for delivering one specific event to one specific endpoint. Because one event can fan out to $N$ endpoints—each succeeding or failing independently—delivery state lives on `deliveries`, not `events`.
   - **`delivery_attempts`**: An append-only audit history of every HTTP attempt (`attempt_number`, `http_status`, truncated `response_body`, `error_message`, `duration_ms`).
2. **Minimal Queue Payload (`{ deliveryId }`)**:
   - BullMQ jobs in Redis store **only `{ deliveryId }`** rather than copying the event payload, endpoint URL, or signing secret into Redis.
   - When a worker picks up a job, it queries PostgreSQL for the latest `delivery`, `event`, and `endpoint`.
   - **Why?** If a customer fixes a broken endpoint URL or disables an endpoint (`enabled: false`) while a retry is waiting in Redis, the worker always acts on the fresh database state instead of stale job data.

---

## 2. Why Redis and BullMQ Are Used

Sending outbound HTTP webhooks synchronously inside the `POST /api/v1/events` request handler would block the customer's API call whenever a destination server is slow or offline, and would make multi-minute retry backoffs impossible.

- **Separate API and Worker Processes**:
  - `src/server.ts` runs the HTTP API.
  - `src/worker.ts` runs the background BullMQ worker and recovery loop.
  - Separating these processes ensures heavy outbound webhook traffic never starves incoming API requests, and allows workers to be scaled or restarted independently.
- **Dedicated Redis Connections**:
  - `src/config/redis.ts` creates separate `ioredis` connections for the `Queue` (producer) and `Worker` (consumer) with `maxRetriesPerRequest: null`, preventing the worker's blocking Redis commands from delaying API job submissions.

---

## 3. How Retries and Exponential Backoff Work

When an outbound delivery attempt fails, `src/modules/deliveries/retry-policy.ts` decides whether and when to retry:

1. **Retryable vs. Non-Retryable Failures**:
   - **Retryable**: Network errors/timeouts (`httpStatus === null`), `408 Request Timeout`, `429 Too Many Requests`, and `5xx` server errors (`500–599`).
   - **Non-Retryable**: `2xx` (already succeeded), `3xx` (redirects are not followed to prevent SSRF bypasses), and client errors such as `400`, `401`, `403`, and `404` (marked `"failed"` immediately on Attempt #1).
2. **Exponential Backoff Schedule**:
   - Maximum automatic attempts per cycle: **5**.
   - Delay formula:
     $$\text{delay} = 30\text{s} \times 2^{\text{attempt} - 1}$$
   - Schedule:
     - After Attempt 1 fails $\rightarrow$ wait **30 seconds**
     - After Attempt 2 fails $\rightarrow$ wait **1 minute** (60s)
     - After Attempt 3 fails $\rightarrow$ wait **2 minutes** (120s)
     - After Attempt 4 fails $\rightarrow$ wait **4 minutes** (240s)
     - After Attempt 5 fails $\rightarrow$ retries exhausted; marked **`failed`** (`next_attempt_at = NULL`).
3. **Database-Controlled Delayed Scheduling**:
   - Instead of blocking a worker thread with `sleep()` or relying on opaque internal queue retries, Relay updates `deliveries.status = 'retrying'` and `next_attempt_at` in PostgreSQL, then schedules a delayed BullMQ job (`delay: delayMs`, `jobId: "${deliveryId}:retry:${attemptCount}"`).

---

## 4. How Webhook Signatures Are Generated

Because customer webhook URLs are publicly reachable on the internet, receivers need cryptographic proof that an incoming request genuinely came from Relay and was not tampered with in transit.

1. **One-Way Hashing (`api_keys`) vs. Shared Signing Secrets (`endpoints`)**:
   - **API keys (`rl_live_...`)** are hashed with `SHA-256` in PostgreSQL (`key_hash`) because the client sends the key to Relay for verification; Relay never needs the raw key after creation.
   - **Endpoint signing secrets (`whsec_...`)** are stored on `endpoints` (and hidden from `GET`/`PATCH`/`DELETE` responses) because Relay's background worker needs the raw secret to compute outbound HMAC signatures.
2. **HMAC-SHA256 Signing (`src/modules/deliveries/signature.ts`)**:
   - Relay serializes the JSON event envelope **once** (`bodyString = JSON.stringify(...)`) and computes:
     $$\text{signature} = \text{HMAC-SHA256}(\text{signingSecret}, \text{bodyString})$$
   - Sent in the `X-Relay-Signature: sha256=<hex>` header alongside `X-Relay-Event-Id` and `X-Relay-Event-Type`.
   - Receivers verify the signature using constant-time byte comparison (`crypto.timingSafeEqual`) to prevent timing side-channel attacks.

---

## 5. Why Duplicate Deliveries Are Possible (At-Least-Once Delivery)

Relay provides **at-least-once delivery** semantics. Even with atomic claiming, a destination endpoint can occasionally receive the same event more than once:

1. **Ambiguous Network Failures**:
   - The worker sends the `HTTP POST` request to `https://myfinance.com/webhooks/wallet`.
   - `MyFinance` receives the request and processes the payment, **but** the network connection drops (or times out after 10 seconds) before `MyFinance`'s `200 OK` response reaches Relay.
   - Because Relay cannot know whether the destination processed the request, Relay must assume it failed and schedule a retry.
2. **Worker Crash After HTTP Send, Before DB Commit**:
   - If the worker process crashes in the millisecond after sending the HTTP request but before committing `status = 'success'` to PostgreSQL, the recovery worker will eventually reclaim and re-send the delivery.
3. **How Receivers Deduplicate**:
   - Every outbound webhook includes the immutable `id` (`X-Relay-Event-Id` and `body.id`), which stays identical across all retries and replays. Receivers should use this event ID as an idempotency key on their side.

---

## 6. Atomic Claiming, Outbox Semantics, and Crash Recovery

Relay protects against concurrency bugs, worker crashes, and Redis outages through three mechanisms:

### A. Atomic Delivery Claiming (`claimDelivery`)
Instead of a `SELECT`-then-`UPDATE` check (which suffers from race conditions when two workers pick up the same delivery simultaneously), workers claim a delivery via a single atomic PostgreSQL `UPDATE ... RETURNING`:
- A delivery can only transition to `'processing'` if its current status is `'pending'`, due `'retrying'` (`next_attempt_at <= NOW()`), or a stale `'processing'` claim (`processing_started_at <= NOW() - 5 minutes`).
- PostgreSQL row-level locking guarantees that only **one** worker receives the updated row; any concurrent worker receives `0` rows (`null`) and skips the job immediately.

### B. `deliveries` as a Transactional Outbox (`recoverMissedDeliveries`)
PostgreSQL and Redis are separate systems and cannot share an atomic transaction. If PostgreSQL commits an event and its `deliveries` rows (`status = 'pending'`, `next_attempt_at = NOW()`), and Redis is temporarily down when `enqueueDeliveriesForEvent` runs:
- The `events.service.ts` `try / catch` logs the enqueue error while preserving the committed PostgreSQL rows.
- Because `deliveries` rows are committed inside the same PostgreSQL transaction as `events` with `status` and `next_attempt_at`, the `deliveries` table itself acts as Relay's durable outbox.
- Every 60 seconds, `recoverMissedDeliveries()` in `recovery.worker.ts` queries PostgreSQL for any `'pending'` or `'retrying'` deliveries whose `next_attempt_at` is overdue by more than 30 seconds and enqueues them into BullMQ.

### C. Stale Crash Recovery (`recoverStaleDeliveries`)
If a worker claims a delivery (`status = 'processing'`, `processing_started_at = NOW()`) and crashes mid-flight:
- Every 60 seconds, `recoverStaleDeliveries()` in `recovery.worker.ts` finds deliveries stuck in `'processing'` where `processing_started_at <= NOW() - 5 minutes`, resets them to `status = 'pending'` (`processing_started_at = NULL`), and re-enqueues them into BullMQ.
