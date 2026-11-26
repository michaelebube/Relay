import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app";
import { db } from "../../src/db";
import { deliveries, deliveryAttempts } from "../../src/db/schema";
import { verifyWebhookSignature } from "../../src/modules/deliveries/signature";
import { processDeliveryJob } from "../../src/workers/delivery.worker";
import { createTestClientWithKey, resetDatabase } from "../helpers/test-database";
import { startTestReceiver } from "../helpers/test-receiver";

describe("Integration: Delivery Flow", () => {
  let receiver: Awaited<ReturnType<typeof startTestReceiver>>;

  beforeAll(async () => {
    receiver = await startTestReceiver();
  });

  afterAll(async () => {
    await resetDatabase();
    await receiver.close();
  });

  beforeEach(async () => {
    await resetDatabase();
    receiver.clearRequests();
    receiver.setBehavior({ status: 200, delayMs: 0 });
  });

  it("delivers a signed webhook to the receiver (HTTP 200) and marks delivery as success", async () => {
    const { rawKey } = await createTestClientWithKey("MyFinance");

    const endpointRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: receiver.url,
        description: "Test receiver",
        subscriptions: ["payment.successful"],
      });

    expect(endpointRes.status).toBe(201);
    const signingSecret: string = endpointRes.body.data.signingSecret;

    const eventRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        eventType: "payment.successful",
        payload: { paymentId: "pay_ok_1", amount: 50000, currency: "NGN" },
      });

    expect(eventRes.status).toBe(202);
    const eventId = eventRes.body.event.id;

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventId));

    expect(delivery).toBeDefined();
    expect(delivery.status).toBe("pending");

    // Process the delivery job
    const outcome = await processDeliveryJob(delivery.id);
    expect(outcome.claimed).toBe(true);

    // 1. Verify the receiver received the webhook with a valid HMAC-SHA256 signature
    expect(receiver.requests).toHaveLength(1);
    const receivedReq = receiver.requests[0];
    expect(receivedReq.headers["x-relay-event-id"]).toBe(eventId);
    expect(receivedReq.headers["x-relay-event-type"]).toBe("payment.successful");

    const signatureHeader = String(receivedReq.headers["x-relay-signature"]);
    expect(
      verifyWebhookSignature(receivedReq.rawBody, signingSecret, signatureHeader)
    ).toBe(true);

    // 2. Verify PostgreSQL state: delivery is 'success' and 1 attempt is recorded
    const [updatedDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(updatedDelivery.status).toBe("success");
    expect(updatedDelivery.attemptCount).toBe(1);
    expect(updatedDelivery.nextAttemptAt).toBeNull();

    const attempts = await db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, delivery.id));

    expect(attempts).toHaveLength(1);
    expect(attempts[0].attemptNumber).toBe(1);
    expect(attempts[0].status).toBe("success");
    expect(attempts[0].httpStatus).toBe(200);
  });

  it("ensures only one worker claims and sends a delivery when two workers run concurrently", async () => {
    const { rawKey } = await createTestClientWithKey("MyFinance");

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: receiver.url,
        subscriptions: ["payment.successful"],
      });

    const eventRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        eventType: "payment.successful",
        payload: { paymentId: "pay_concurrent_1" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    // Run two workers simultaneously on the exact same deliveryId
    const [worker1, worker2] = await Promise.all([
      processDeliveryJob(delivery.id),
      processDeliveryJob(delivery.id),
    ]);

    const claimedCount = [worker1.claimed, worker2.claimed].filter(Boolean).length;
    expect(claimedCount).toBe(1);

    // Receiver must only receive the webhook ONCE
    expect(receiver.requests).toHaveLength(1);
  });
});
