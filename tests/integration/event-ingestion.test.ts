import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app";
import { db } from "../../src/db";
import { deliveries, endpoints, endpointSubscriptions, events } from "../../src/db/schema";
import { createTestClientWithKey, resetDatabase } from "../helpers/test-database";

describe("Integration: Event Ingestion", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await resetDatabase();
  });

  it("rejects event ingestion with an invalid API key (401)", async () => {
    const eventsBefore = await db.select().from(events);

    const response = await request(app)
      .post("/api/v1/events")
      .set("Authorization", "Bearer rl_live_invalid_key_12345")
      .send({
        eventType: "payment.successful",
        payload: { paymentId: "pay_1", amount: 50000 },
      });

    expect(response.status).toBe(401);

    const eventsAfter = await db.select().from(events);
    expect(eventsAfter).toHaveLength(eventsBefore.length);
  });

  it("persists a valid event with zero deliveries when no endpoints match", async () => {
    const { client, rawKey } = await createTestClientWithKey("MyFinance");

    const response = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        eventType: "user.deleted",
        payload: { userId: "usr_99" },
      });

    expect(response.status).toBe(202);
    expect(response.body.deliveriesCreated).toBe(0);

    // Verify in PostgreSQL: event exists, zero delivery records exist
    const savedEvents = await db
      .select()
      .from(events)
      .where(eq(events.clientId, client.id));
    expect(savedEvents).toHaveLength(1);
    expect(savedEvents[0].eventType).toBe("user.deleted");
    expect(savedEvents[0].payload).toEqual({ userId: "usr_99" });

    const savedDeliveries = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, savedEvents[0].id));
    expect(savedDeliveries).toHaveLength(0);
  });

  it("creates two independent pending deliveries when two endpoints match the event type", async () => {
    const { rawKey } = await createTestClientWithKey("MyFinance");

    // Register two endpoints subscribed to payment.successful, plus a third subscribed to a different event
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: "http://localhost:4000/webhooks/wallet",
        subscriptions: ["payment.successful"],
      });

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: "http://localhost:4000/webhooks/analytics",
        subscriptions: ["payment.successful"],
      });

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: "http://localhost:4000/webhooks/email",
        subscriptions: ["user.registered"],
      });

    const response = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        eventType: "payment.successful",
        payload: { paymentId: "pay_123", amount: 50000, currency: "NGN" },
      });

    expect(response.status).toBe(202);
    expect(response.body.deliveriesCreated).toBe(2);

    // Verify in PostgreSQL that two independent pending deliveries were created
    const eventId = response.body.event.id;
    const savedDeliveries = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, eventId));

    expect(savedDeliveries).toHaveLength(2);
    expect(savedDeliveries[0].status).toBe("pending");
    expect(savedDeliveries[1].status).toBe("pending");
    expect(savedDeliveries[0].endpointId).not.toBe(savedDeliveries[1].endpointId);
  });

  it("prevents duplicate events and duplicate deliveries when the same idempotencyKey is sent twice", async () => {
    const { client, rawKey } = await createTestClientWithKey("MyFinance");

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`)
      .send({
        url: "http://localhost:4000/webhooks/wallet",
        subscriptions: ["payment.successful"],
      });

    const eventPayload = {
      eventType: "payment.successful",
      payload: { paymentId: "pay_idem_1", amount: 25000 },
      idempotencyKey: "idem_pay_1",
    };

    const firstRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send(eventPayload);

    const secondRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${rawKey}`)
      .send(eventPayload);

    expect(firstRes.status).toBe(202);
    expect(secondRes.status).toBe(202);
    expect(secondRes.body.event.id).toBe(firstRes.body.event.id);
    expect(secondRes.body.message).toBe("Event already accepted");

    // Verify in PostgreSQL: only 1 event and 1 delivery exist
    const savedEvents = await db
      .select()
      .from(events)
      .where(eq(events.clientId, client.id));
    expect(savedEvents).toHaveLength(1);

    const savedDeliveries = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.eventId, firstRes.body.event.id));
    expect(savedDeliveries).toHaveLength(1);
  });
});
