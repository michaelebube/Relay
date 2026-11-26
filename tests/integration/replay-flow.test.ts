import { asc, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app";
import { db } from "../../src/db";
import { deliveries, deliveryAttempts } from "../../src/db/schema";
import { processDeliveryJob } from "../../src/workers/delivery.worker";
import { createTestClientWithKey, resetDatabase } from "../helpers/test-database";
import { startTestReceiver } from "../helpers/test-receiver";

describe("Integration: Manual Replay Flow", () => {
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

  it("replays a failed delivery and records a new attempt while preserving prior attempt history", async () => {
    // 1. Fail on attempt #1 with HTTP 400 (non-retryable -> status becomes 'failed')
    receiver.setBehavior({ status: 400 });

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
        payload: { paymentId: "pay_replay_flow_1" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    await processDeliveryJob(delivery.id);

    const [failedDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(failedDelivery.status).toBe("failed");

    // 2. Fix the receiver (now returns HTTP 200) and trigger manual replay
    receiver.setBehavior({ status: 200 });

    const replayRes = await request(app)
      .post(`/api/v1/deliveries/${delivery.id}/replay`)
      .set("Authorization", `Bearer ${rawKey}`);

    expect(replayRes.status).toBe(202);
    expect(replayRes.body.data.status).toBe("pending");

    // 3. Process the replayed delivery
    await processDeliveryJob(delivery.id);

    const [succeededDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(succeededDelivery.status).toBe("success");

    // Verify both attempts (#1 failed, #2 succeeded) are preserved in delivery_attempts
    const attempts = await db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, delivery.id))
      .orderBy(asc(deliveryAttempts.attemptNumber));

    expect(attempts).toHaveLength(2);
    expect(attempts[0].attemptNumber).toBe(1);
    expect(attempts[0].status).toBe("failed");
    expect(attempts[0].httpStatus).toBe(400);

    expect(attempts[1].attemptNumber).toBe(2);
    expect(attempts[1].status).toBe("success");
    expect(attempts[1].httpStatus).toBe(200);
  });

  it("rejects cross-client replay attempts (BOLA protection)", async () => {
    receiver.setBehavior({ status: 400 });

    const clientA = await createTestClientWithKey("MyFinance");
    const clientB = await createTestClientWithKey("OtherCorp");

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${clientA.rawKey}`)
      .send({
        url: receiver.url,
        subscriptions: ["payment.successful"],
      });

    const eventRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${clientA.rawKey}`)
      .send({
        eventType: "payment.successful",
        payload: { paymentId: "pay_bola_replay" },
      });

    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventRes.body.event.id));

    await processDeliveryJob(delivery.id);

    // Client B attempts to replay Client A's failed delivery
    const crossReplayRes = await request(app)
      .post(`/api/v1/deliveries/${delivery.id}/replay`)
      .set("Authorization", `Bearer ${clientB.rawKey}`);

    expect(crossReplayRes.status).toBe(404);

    // Verify Client A's delivery remains in 'failed' state untouched
    const [untouchedDelivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, delivery.id));

    expect(untouchedDelivery.status).toBe("failed");
  });
});
