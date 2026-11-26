# Relay API Documentation

Relay is an asynchronous webhook delivery platform. Customer applications register destination endpoints and publish events to Relay; Relay persists events, matches subscribed endpoints, signs outbound payloads with HMAC-SHA256, and reliably delivers webhooks with exponential backoff and manual replay.

---

## Base URL

```text
http://localhost:3000
```

Maximum JSON request body size: **`128kb`**.

---

## Authentication

All `/api/v1/*` routes require a Bearer API key in the `Authorization` header:

```http
Authorization: Bearer rl_live_<64_hex_chars>
```

- Relay hashes the supplied key using `SHA-256` and compares it against `api_keys.key_hash` in PostgreSQL.
- Raw API keys are returned once at creation time and are never stored in plaintext.
- If the header is missing, malformed, unknown, or revoked (`revoked_at IS NOT NULL`), Relay responds with `401 Unauthorized`:

```json
{
  "error": "Unauthorized"
}
```

---

## Endpoints Summary

| Method | Endpoint | Auth Required | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | No | Service health check |
| `POST` | `/api/v1/endpoints` | Yes | Register a new webhook destination endpoint |
| `GET` | `/api/v1/endpoints` | Yes | List all endpoints owned by the authenticated client |
| `GET` | `/api/v1/endpoints/:id` | Yes | Retrieve a single endpoint by ID |
| `PATCH` | `/api/v1/endpoints/:id` | Yes | Update an endpoint's URL, description, status, or subscriptions |
| `DELETE` | `/api/v1/endpoints/:id` | Yes | Delete an endpoint and cascade-delete its subscriptions/deliveries |
| `POST` | `/api/v1/events` | Yes | Publish an event for asynchronous webhook fan-out |
| `POST` | `/api/v1/deliveries/:id/replay` | Yes | Manually replay a permanently failed delivery |

---

## 1. Health Check

### `GET /health`

**Response (`200 OK`)**:
```json
{
  "status": "ok",
  "service": "Relay"
}
```

---

## 2. Webhook Endpoint Management

All endpoint queries are scoped to the authenticated client (`clientId`). Attempting to fetch, update, or delete another client's endpoint returns `404 Not Found` (preventing BOLA/IDOR and existence leakage).

### `POST /api/v1/endpoints`
Registers a new destination URL and its event subscriptions inside a database transaction.

**Request Body**:
```json
{
  "url": "https://myfinance.com/webhooks/wallet",
  "description": "Wallet notifications",
  "subscriptions": [
    "payment.successful",
    "wallet.funded"
  ]
}
```
- `url` *(required)*: Must be a valid `http://` or `https://` URL.
- `description` *(optional)*: Non-empty string.
- `subscriptions` *(required)*: Non-empty array of event type strings (duplicate strings are automatically deduplicated).

**Response (`201 Created`)**:
> **Important**: `signingSecret` (`whsec_...`) is only returned in the `POST /api/v1/endpoints` creation response. It is omitted from `GET`, `PATCH`, and `DELETE` responses.

```json
{
  "data": {
    "id": "22222222-2222-4222-8222-222222222222",
    "clientId": "11111111-1111-4111-8111-111111111111",
    "url": "https://myfinance.com/webhooks/wallet",
    "description": "Wallet notifications",
    "signingSecret": "whsec_example_signing_secret_not_a_real_key",
    "enabled": true,
    "createdAt": "2026-11-26T14:00:00.000Z",
    "updatedAt": "2026-11-26T14:00:00.000Z",
    "subscriptions": [
      "payment.successful",
      "wallet.funded"
    ]
  }
}
```

**Error Response (`400 Bad Request`)**:
```json
{
  "error": "Validation failed",
  "details": {
    "url": ["Must be a valid http:// or https:// URL"],
    "subscriptions": ["At least one event subscription is required"]
  }
}
```

---

### `GET /api/v1/endpoints`
Lists all endpoints belonging to the authenticated client and their subscribed event types.

**Response (`200 OK`)**:
```json
{
  "data": [
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "clientId": "11111111-1111-4111-8111-111111111111",
      "url": "https://myfinance.com/webhooks/wallet",
      "description": "Wallet notifications",
      "enabled": true,
      "createdAt": "2026-11-26T14:00:00.000Z",
      "updatedAt": "2026-11-26T14:00:00.000Z",
      "subscriptions": [
        "payment.successful",
        "wallet.funded"
      ]
    }
  ]
}
```

---

### `GET /api/v1/endpoints/:id`
Retrieves a single endpoint owned by the authenticated client.

- **`200 OK`**: Returns `{ "data": { ...endpoint } }`.
- **`400 Bad Request`**: If `:id` is not a valid UUID (`{ "error": "Invalid endpoint ID format" }`).
- **`404 Not Found`**: If the endpoint does not exist or belongs to another client (`{ "error": "Endpoint not found" }`).

---

### `PATCH /api/v1/endpoints/:id`
Partially updates an endpoint. At least one field must be provided. If `subscriptions` is provided, the endpoint's subscriptions are atomically replaced inside a PostgreSQL transaction.

**Request Body**:
```json
{
  "enabled": false,
  "subscriptions": [
    "payment.successful",
    "payment.failed"
  ]
}
```

**Response (`200 OK`)**:
```json
{
  "data": {
    "id": "22222222-2222-4222-8222-222222222222",
    "clientId": "11111111-1111-4111-8111-111111111111",
    "url": "https://myfinance.com/webhooks/wallet",
    "description": "Wallet notifications",
    "enabled": false,
    "createdAt": "2026-11-26T14:00:00.000Z",
    "updatedAt": "2026-11-26T14:05:00.000Z",
    "subscriptions": [
      "payment.successful",
      "payment.failed"
    ]
  }
}
```

---

### `DELETE /api/v1/endpoints/:id`
Deletes an endpoint owned by the authenticated client.

**Response (`200 OK`)**:
```json
{
  "message": "Endpoint deleted successfully",
  "data": {
    "id": "22222222-2222-4222-8222-222222222222",
    "clientId": "11111111-1111-4111-8111-111111111111",
    "url": "https://myfinance.com/webhooks/wallet",
    "description": "Wallet notifications",
    "enabled": false,
    "createdAt": "2026-11-26T14:00:00.000Z",
    "updatedAt": "2026-11-26T14:05:00.000Z"
  }
}
```

---

## 3. Event Ingestion

### `POST /api/v1/events`
Accepts an event from a customer application, persists the event, finds all **enabled** endpoints owned by that client subscribed to `eventType`, creates a `pending` delivery record for each matching endpoint in a single PostgreSQL transaction, enqueues the delivery jobs in BullMQ, and immediately returns `202 Accepted`.

**Request Body**:
```json
{
  "eventType": "payment.successful",
  "payload": {
    "paymentId": "pay_123",
    "amount": 50000,
    "currency": "NGN"
  },
  "idempotencyKey": "payment-pay_123-successful"
}
```
- `eventType` *(required)*: Non-empty string.
- `payload` *(required)*: JSON object (`Record<string, unknown>`).
- `idempotencyKey` *(optional)*: Non-empty string used for deduplication per client.

**Response (`202 Accepted` — New Event)**:
```json
{
  "message": "Event accepted",
  "event": {
    "id": "33333333-3333-4333-8333-333333333333",
    "eventType": "payment.successful",
    "status": "accepted"
  },
  "deliveriesCreated": 2
}
```

#### Idempotency Behaviour
- Uniqueness is enforced at the database level via a composite `UNIQUE(client_id, idempotency_key)` constraint using `INSERT ... ON CONFLICT DO NOTHING`.
- If the same client sends a repeated request with an already-used `idempotencyKey`, Relay does **not** create duplicate events or duplicate delivery records. Instead, it returns `202 Accepted` with `"message": "Event already accepted"` and the original `event.id` and `deliveriesCreated` count.
- If `idempotencyKey` is omitted (`NULL`), each request is treated as a distinct new event.

---

## 4. Manual Delivery Replay

### `POST /api/v1/deliveries/:id/replay`
Allows a customer to manually replay a delivery that has reached the permanent `"failed"` state (either due to a non-retryable `4xx` response or after exhausting all 5 automatic attempts).

- Verifies that the delivery belongs to the authenticated client (`404 Not Found` if not found or owned by another client).
- Verifies that the delivery's current status is `"failed"` (`400 Bad Request` if the delivery is already `"success"`, `"pending"`, `"processing"`, or `"retrying"`).
- Resets `status` to `"pending"` and `attemptCount` to `0` (granting a fresh retry cycle) while preserving all prior historical attempt rows in `delivery_attempts`.
- Enqueues a new job in BullMQ.

**Response (`202 Accepted`)**:
```json
{
  "message": "Delivery replay queued",
  "data": {
    "id": "44444444-4444-4444-8444-444444444444",
    "eventId": "33333333-3333-4333-8333-333333333333",
    "endpointId": "22222222-2222-4222-8222-222222222222",
    "status": "pending",
    "attemptCount": 0,
    "nextAttemptAt": "2026-11-26T15:10:00.000Z",
    "lastAttemptAt": "2026-11-26T15:02:00.000Z",
    "processingStartedAt": null,
    "createdAt": "2026-11-26T15:00:00.000Z",
    "updatedAt": "2026-11-26T15:10:00.000Z"
  }
}
```

**Error Response (`400 Bad Request` — Non-Failed Delivery)**:
```json
{
  "error": "Only failed deliveries can be replayed (current status: 'success')"
}
```

---

## 5. Outbound Webhook Format & Signature Verification

When Relay delivers a webhook to a customer's destination URL, it sends an `HTTP POST` request with a 10-second timeout and redirects disabled (`redirect: "manual"`).

### Outbound Headers
```http
Content-Type: application/json
X-Relay-Event-Id: 33333333-3333-4333-8333-333333333333
X-Relay-Event-Type: payment.successful
X-Relay-Signature: sha256=example_hmac_sha256_hex_digest
```

### Outbound JSON Body Envelope
```json
{
  "id": "33333333-3333-4333-8333-333333333333",
  "type": "payment.successful",
  "createdAt": "2026-11-26T14:00:00.000Z",
  "data": {
    "paymentId": "pay_123",
    "amount": 50000,
    "currency": "NGN"
  }
}
```

### Verifying `X-Relay-Signature`
Receivers should compute `HMAC-SHA256(signingSecret, rawRequestBodyString)` and compare it against the `X-Relay-Signature` header using `crypto.timingSafeEqual()`.
