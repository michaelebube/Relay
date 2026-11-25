import { eq, and, or, lte, isNull, inArray } from "drizzle-orm";
import { db } from "../../db";
import { deliveries, events } from "../../db/schema";
import { deliveryQueue } from "../../queues/delivery.queue";

const STALE_PROCESSING_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const MISSED_QUEUE_GRACE_MS = 30 * 1000; // 30 seconds

export async function claimDelivery(deliveryId: string) {
  const now = new Date();
  const staleThreshold = new Date(now.getTime() - STALE_PROCESSING_TIMEOUT_MS);

  const [claimed] = await db
    .update(deliveries)
    .set({
      status: "processing",
      processingStartedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(deliveries.id, deliveryId),
        or(
          eq(deliveries.status, "pending"),
          and(
            eq(deliveries.status, "retrying"),
            or(
              isNull(deliveries.nextAttemptAt),
              lte(deliveries.nextAttemptAt, now)
            )
          ),
          and(
            eq(deliveries.status, "processing"),
            lte(deliveries.processingStartedAt, staleThreshold)
          )
        )
      )
    )
    .returning();

  return claimed ?? null;
}

export async function recoverStaleDeliveries() {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - STALE_PROCESSING_TIMEOUT_MS);

  const recoveredDeliveries = await db
    .update(deliveries)
    .set({
      status: "pending",
      processingStartedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(deliveries.status, "processing"),
        lte(deliveries.processingStartedAt, staleCutoff)
      )
    )
    .returning();

  await Promise.all(
    recoveredDeliveries.map((delivery) =>
      deliveryQueue.add(
        "deliver-webhook",
        { deliveryId: delivery.id },
        { jobId: `${delivery.id}:recovery:${now.getTime()}` }
      )
    )
  );

  return recoveredDeliveries.length;
}

export async function recoverMissedDeliveries() {
  const now = new Date();
  const overdueCutoff = new Date(now.getTime() - MISSED_QUEUE_GRACE_MS);

  // Find deliveries in 'pending' or 'retrying' whose scheduled attempt time
  // passed at least 30 seconds ago (meaning Redis missed or lost the queue job).
  const missedDeliveries = await db
    .select()
    .from(deliveries)
    .where(
      and(
        inArray(deliveries.status, ["pending", "retrying"]),
        or(
          isNull(deliveries.nextAttemptAt),
          lte(deliveries.nextAttemptAt, overdueCutoff)
        )
      )
    );

  await Promise.all(
    missedDeliveries.map((delivery) =>
      deliveryQueue.add(
        "deliver-webhook",
        { deliveryId: delivery.id },
        { jobId: `${delivery.id}:missed:${now.getTime()}` }
      )
    )
  );

  return missedDeliveries.length;
}

export async function enqueueDelivery(deliveryId: string) {
  await deliveryQueue.add(
    "deliver-webhook",
    { deliveryId },
    { jobId: deliveryId }
  );
}

export async function scheduleDeliveryRetry(
  deliveryId: string,
  afterAttemptNumber: number,
  delayMs: number
) {
  await deliveryQueue.add(
    "deliver-webhook",
    { deliveryId },
    {
      jobId: `${deliveryId}:retry:${afterAttemptNumber}`,
      delay: delayMs,
    }
  );
}

export async function enqueueDeliveriesForEvent(eventId: string) {
  const pendingDeliveries = await db
    .select()
    .from(deliveries)
    .where(
      and(eq(deliveries.eventId, eventId), eq(deliveries.status, "pending"))
    );

  await Promise.all(
    pendingDeliveries.map((delivery) => enqueueDelivery(delivery.id))
  );

  return pendingDeliveries.length;
}

export type ReplayDeliveryResult =
  | { outcome: "not_found" }
  | { outcome: "not_eligible"; currentStatus: string }
  | { outcome: "replayed"; delivery: typeof deliveries.$inferSelect };

export async function replayDelivery(
  clientId: string,
  deliveryId: string
): Promise<ReplayDeliveryResult> {
  // Step 1 & 2: Retrieve the delivery and verify it belongs to the authenticated client.
  const [record] = await db
    .select({
      delivery: deliveries,
    })
    .from(deliveries)
    .innerJoin(events, eq(deliveries.eventId, events.id))
    .where(and(eq(deliveries.id, deliveryId), eq(events.clientId, clientId)));

  if (!record) {
    return { outcome: "not_found" };
  }

  // Step 3: Check that the delivery is currently in the 'failed' state.
  if (record.delivery.status !== "failed") {
    return {
      outcome: "not_eligible",
      currentStatus: record.delivery.status,
    };
  }

  const now = new Date();

  // Step 4: Atomically transition the delivery from 'failed' -> 'pending'
  // and reset attemptCount to 0 for the new replay cycle (while keeping delivery_attempts rows intact).
  const [updatedDelivery] = await db
    .update(deliveries)
    .set({
      status: "pending",
      attemptCount: 0,
      processingStartedAt: null,
      nextAttemptAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(deliveries.id, deliveryId), eq(deliveries.status, "failed"))
    )
    .returning();

  if (!updatedDelivery) {
    return {
      outcome: "not_eligible",
      currentStatus: "pending",
    };
  }

  // Step 5: Enqueue a fresh replay job into BullMQ.
  await deliveryQueue.add(
    "deliver-webhook",
    { deliveryId: updatedDelivery.id },
    {
      jobId: `${updatedDelivery.id}:replay:${now.getTime()}`,
    }
  );

  return {
    outcome: "replayed",
    delivery: updatedDelivery,
  };
}
