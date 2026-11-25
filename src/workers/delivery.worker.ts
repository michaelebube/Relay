import { Worker } from "bullmq";
import { and, eq } from "drizzle-orm";
import { workerRedisConnection } from "../config/redis";
import { db } from "../db";
import { deliveries, endpoints, events } from "../db/schema";
import {
  claimDelivery,
  scheduleDeliveryRetry,
} from "../modules/deliveries/deliveries.service";
import { recordDeliveryAttempt } from "../modules/deliveries/delivery-attempts.service";
import { sendWebhookRequest } from "../modules/deliveries/http-delivery";
import { evaluateRetryPolicy } from "../modules/deliveries/retry-policy";
import { DELIVERY_QUEUE_NAME, DeliveryJobData } from "../queues/delivery.queue";

export const deliveryWorker = new Worker<DeliveryJobData>(
  DELIVERY_QUEUE_NAME,
  async (job) => {
    const { deliveryId } = job.data;

    // Step 1: Atomically claim the delivery in PostgreSQL.
    // Only ONE worker can transition a delivery into 'processing'.
    // If another worker already claimed it (or it's already 'success' / 'failed'),
    // `claimDelivery` returns null and this worker exits immediately.
    const claimedDelivery = await claimDelivery(deliveryId);

    if (!claimedDelivery) {
      console.log(
        `[Worker] Delivery ${deliveryId} could not be claimed (already claimed, completed, or not due yet). Skipping.`
      );
      return;
    }

    // Step 2: Load the associated event and endpoint for the claimed delivery.
    const [record] = await db
      .select({
        event: events,
        endpoint: endpoints,
      })
      .from(deliveries)
      .innerJoin(events, eq(deliveries.eventId, events.id))
      .innerJoin(endpoints, eq(deliveries.endpointId, endpoints.id))
      .where(eq(deliveries.id, deliveryId));

    if (!record) {
      console.warn(`Delivery ${deliveryId} event or endpoint no longer exists. Skipping.`);
      return;
    }

    const { event, endpoint } = record;

    // If the customer disabled the endpoint before delivery ran, mark it failed and stop.
    if (!endpoint.enabled) {
      await db
        .update(deliveries)
        .set({
          status: "failed",
          processingStartedAt: null,
          nextAttemptAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(deliveries.id, deliveryId),
            eq(deliveries.status, "processing")
          )
        );

      console.log(
        `Endpoint ${endpoint.id} is disabled. Marking delivery ${deliveryId} as failed.`
      );
      return;
    }

    // Steps 3, 4 & 5: Construct envelope, sign with HMAC-SHA256, and send HTTP POST.
    const result = await sendWebhookRequest({
      url: endpoint.url,
      signingSecret: endpoint.signingSecret,
      event: {
        id: event.id,
        eventType: event.eventType,
        createdAt: event.createdAt,
        payload: event.payload,
      },
    });

    // Step 6: Record the attempt in delivery_attempts and atomically increment attemptCount.
    const { delivery: updatedDelivery } = await recordDeliveryAttempt({
      deliveryId,
      success: result.success,
      httpStatus: result.statusCode,
      responseBody: result.responseBody,
      errorMessage: result.errorMessage,
      durationMs: result.durationMs,
    });

    // Step 7: Update delivery status based on outcome and retry policy.
    // Guarded with `status = 'processing'` so a 'success' delivery is never overwritten.
    if (result.success) {
      await db
        .update(deliveries)
        .set({
          status: "success",
          processingStartedAt: null,
          nextAttemptAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(deliveries.id, deliveryId),
            eq(deliveries.status, "processing")
          )
        );

      console.log(
        `[Worker] Delivery ${deliveryId} succeeded on attempt #${updatedDelivery.attemptCount} (HTTP ${result.statusCode} in ${result.durationMs}ms)`
      );
      return;
    }

    const retryDecision = evaluateRetryPolicy(
      updatedDelivery.attemptCount,
      result.statusCode
    );

    if (retryDecision.shouldRetry && retryDecision.delayMs !== null) {
      await db
        .update(deliveries)
        .set({
          status: "retrying",
          processingStartedAt: null,
          nextAttemptAt: retryDecision.nextAttemptAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(deliveries.id, deliveryId),
            eq(deliveries.status, "processing")
          )
        );

      await scheduleDeliveryRetry(
        deliveryId,
        updatedDelivery.attemptCount,
        retryDecision.delayMs
      );

      console.warn(
        `[Worker] Delivery ${deliveryId} failed on attempt #${updatedDelivery.attemptCount} (${result.errorMessage}). Scheduled retry in ${retryDecision.delayMs / 1000}s.`
      );
      return;
    }

    await db
      .update(deliveries)
      .set({
        status: "failed",
        processingStartedAt: null,
        nextAttemptAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deliveries.id, deliveryId),
          eq(deliveries.status, "processing")
        )
      );

    console.error(
      `[Worker] Delivery ${deliveryId} permanently failed on attempt #${updatedDelivery.attemptCount} (${result.errorMessage}). Exhausted: ${retryDecision.exhausted}`
    );
  },
  {
    connection: workerRedisConnection,
  }
);

deliveryWorker.on("active", (job) => {
  console.log(
    `[Worker] Job ${job.id} started (deliveryId: ${job.data.deliveryId})`
  );
});

deliveryWorker.on("completed", (job) => {
  console.log(
    `[Worker] Job ${job.id} completed (deliveryId: ${job.data.deliveryId})`
  );
});

deliveryWorker.on("failed", (job, err) => {
  console.error(
    `[Worker] Job ${job?.id} failed (deliveryId: ${job?.data.deliveryId}):`,
    err.message
  );
});

deliveryWorker.on("error", (err) => {
  console.error("[Worker] Worker error:", err);
});
