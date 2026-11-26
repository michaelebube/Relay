# Relay — Asynchronous Webhook Delivery Platform

Relay is a multi-tenant webhook delivery backend built with **Node.js, Express, TypeScript, PostgreSQL (Drizzle ORM), Redis, and BullMQ**.

It decouples **event ingestion** from **outbound HTTP webhook delivery**, ensuring customer applications can publish events in milliseconds while Relay handles subscription fan-out, cryptographic HMAC-SHA256 payload signing, exponential backoff retries, crash recovery, and manual delivery replay in the background.

---

## The Problem Relay Solves

When an application (such as a fintech or e-commerce service) sends webhooks directly inside an synchronous HTTP request handler:
1. **Slow or offline destinations block the main API**: Waiting for a third-party server to time out adds seconds of latency to user-facing requests.
2. **Transient outages lose events**: If a destination server returns `503 Service Unavailable` or is temporarily down during a deployment, the webhook is lost unless persisted and retried with backoff.
3. **Lack of visibility and replay**: Without an attempt audit trail, engineers cannot inspect why a webhook failed or replay it once the destination recovers.

Relay solves this by persisting events and delivery state in **PostgreSQL** as the source of truth, queueing asynchronous delivery jobs in **BullMQ + Redis**, and providing automated recovery and manual replay.

---

## Architecture Overview

```text
Customer App
  │  POST /api/v1/events (Bearer rl_live_...)
  ▼
Relay API (src/server.ts)
  ├─ Authenticates SHA-256 hashed API key
  ├─ Validates payload with Zod
  ├─ Commits Event + Pending Deliveries in one PostgreSQL transaction
  ├─ Enqueues `{ deliveryId }` jobs into BullMQ (Redis)
  └─ Returns `202 Accepted`
        │
        ▼
Relay Worker (src/worker.ts)
  ├─ Delivery Worker: Atomically claims delivery -> signs with HMAC-SHA256 -> sends HTTP POST
  │    • 2xx -> marks `success`
  │    • 5xx / 429 / timeout -> records attempt & schedules exponential backoff retry (up to 5 attempts)
  │    • Non-retryable 4xx or 5th failed attempt -> marks `failed`
  └─ Recovery Worker: Periodically rescues stale `processing` claims and missed `pending`/`retrying` jobs
```

For a deep dive into the engineering decisions and API reference, see:
- [Architecture & Engineering Decisions](./docs/architecture.md)
- [API Documentation](./docs/api.md)

---

## Technology Stack

- **Runtime & Language**: Node.js, TypeScript
- **HTTP Framework**: Express 5
- **Database & ORM**: PostgreSQL 17, Drizzle ORM, Drizzle Kit
- **Queue & Background Processing**: Redis 7, BullMQ, `ioredis`
- **Validation & Logging**: Zod, Pino (structured JSON logging with secret redaction)
- **Testing**: Vitest, Supertest

---

## Getting Started

### 1. Prerequisites
- **Node.js** (v20+)
- **Docker & Docker Compose** (for PostgreSQL and Redis)

### 2. Installation
```bash
npm install
```

### 3. Environment Configuration
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

Default `.env` variables:
```env
POSTGRES_USER=relay_user
POSTGRES_PASSWORD=change_me
POSTGRES_DB=relay_db

DATABASE_URL=postgresql://relay_user:change_me@localhost:55432/relay_db
REDIS_URL=redis://localhost:56379
```

### 4. Start PostgreSQL & Redis
```bash
docker compose up -d
```

### 5. Push Database Schema & Seed Demo Client
```bash
npm run db:push
npm run db:seed
```
> Save the `rl_live_...` API key printed by `npm run db:seed`—raw API keys are only displayed once and stored as SHA-256 hashes.

### 6. Start the API Server and Background Worker
Run the API server and worker in separate terminals:

```bash
# Terminal 1: HTTP API Server (port 3000)
npm run dev

# Terminal 2: Background Delivery & Recovery Worker
npm run dev:worker

# Optional Terminal 3: Local Test Webhook Receiver (port 4000)
npx tsx src/dev/receiver.ts
```

---

## Running Tests

Run the integration test suite with Vitest and Supertest (requires the Docker PostgreSQL and Redis containers to be running):

```bash
npm test
```

Run TypeScript type checking:

```bash
npm run typecheck
```
