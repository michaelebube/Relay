import { asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app";
import { db } from "../../src/db";
import { deliveries, deliveryAttempts } from "../../src/db/schema";
import { MAX_DELIVERY_ATTEMPTS } from "../../src/modules/deliveries/retry-policy";
import { processDeliveryJob } from "../../src/workers/delivery.worker";
import { createTestClientWithKey, resetDatabase } from "../helpers/test-database";
import { startTestReceiver } from "../helpers/test-receiver";

describe("Integration: Retry & Exhaustion Flow", () => {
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

  it("schedules a retry when the receiver returns HTTP 500", async () => {
    receiver.setBehavior({ status: 500 });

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
        payload: { paymentId: "pay_500_retry" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    await processDeliveryJob(delivery.id);

    const [updatedDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(updatedDelivery.status).toBe("retrying");
    expect(updatedDelivery.attemptCount).toBe(1);
    expect(updatedDelivery.nextAttemptAt).not.toBeNull();

    const attempts = await db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, delivery.id));

    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe("failed");
    expect(attempts[0].httpStatus).toBe(500);
  });

  it("records a timeout failure and schedules a retry when the receiver times out", async () => {
    // Receiver delays 250ms while worker uses a 50ms timeout
    receiver.setBehavior({ status: 200, delayMs: 250 });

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
        payload: { paymentId: "pay_timeout_test" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    await processDeliveryJob(delivery.id, { timeoutMs: 50 });

    const [updatedDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(updatedDelivery.status).toBe("retrying");
    expect(updatedDelivery.attemptCount).toBe(1);

    const attempts = await db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, delivery.id));

    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe("failed");
    expect(attempts[0].httpStatus).toBeNull();
    expect(attempts[0].errorMessage).toBeTruthy();
  });

  it("marks the delivery as failed after exhausting all 5 maximum attempts", async () => {
    receiver.setBehavior({ status: 503 });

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
        payload: { paymentId: "pay_exhaust_5" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    // Run all 5 attempts by fast-forwarding nextAttemptAt between tries
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      await db
        .update(deliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(deliveries.id, delivery.id));

      await processDeliveryJob(delivery.id);
    }

    const [finalDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(finalDelivery.status).toBe("failed");
    expect(finalDelivery.attemptCount).toBe(MAX_DELIVERY_ATTEMPTS);
    expect(finalDelivery.nextAttemptAt).toBeNull();

    const attempts = await db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, delivery.id))
      .orderBy(asc(deliveryAttempts.attemptNumber));

    expect(attempts).toHaveLength(MAX_DELIVERY_ATTEMPTS);
    expect(attempts.map((a) => a.attemptNumber)).toEqual([1, 2, 3, 4, 5]);
  });
});
