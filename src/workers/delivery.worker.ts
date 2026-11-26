import { Worker } from "bullmq";
import { and, eq } from "drizzle-orm";
import { logger } from "../config/logger";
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

export interface ProcessDeliveryOptions {
  timeoutMs?: number;
}

export async function processDeliveryJob(
  deliveryId: string,
  options?: ProcessDeliveryOptions
) {
  // Step 1: Atomically claim the delivery in PostgreSQL.
  const claimedDelivery = await claimDelivery(deliveryId);

  if (!claimedDelivery) {
    logger.debug(
      { deliveryId },
      "Delivery could not be claimed (already claimed, completed, or not due yet)"
    );
    return { claimed: false as const };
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
    logger.warn(
      { deliveryId },
      "Delivery event or endpoint no longer exists; skipping"
    );
    return { claimed: true as const, status: "missing" as const };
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

    logger.warn(
      {
        deliveryId,
        eventId: event.id,
        endpointId: endpoint.id,
      },
      "Endpoint is disabled; marking delivery as failed"
    );
    return { claimed: true as const, status: "failed" as const };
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
    timeoutMs: options?.timeoutMs,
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

    logger.info(
      {
        deliveryId,
        eventId: event.id,
        endpointId: endpoint.id,
        attempt: updatedDelivery.attemptCount,
        httpStatus: result.statusCode,
        durationMs: result.durationMs,
      },
      "Webhook delivered successfully"
    );
    return { claimed: true as const, status: "success" as const };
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

    logger.warn(
      {
        deliveryId,
        eventId: event.id,
        endpointId: endpoint.id,
        attempt: updatedDelivery.attemptCount,
        httpStatus: result.statusCode,
        errorMessage: result.errorMessage,
        retryDelayMs: retryDecision.delayMs,
        nextAttemptAt: retryDecision.nextAttemptAt,
      },
      "Webhook delivery attempt failed; retry scheduled"
    );
    return { claimed: true as const, status: "retrying" as const };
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

  logger.error(
    {
      deliveryId,
      eventId: event.id,
      endpointId: endpoint.id,
      attempt: updatedDelivery.attemptCount,
      httpStatus: result.statusCode,
      errorMessage: result.errorMessage,
      exhausted: retryDecision.exhausted,
    },
    "Webhook delivery permanently failed"
  );
  return { claimed: true as const, status: "failed" as const };
}

export const deliveryWorker = new Worker<DeliveryJobData>(
  DELIVERY_QUEUE_NAME,
  async (job) => {
    await processDeliveryJob(job.data.deliveryId);
  },
  {
    connection: workerRedisConnection,
    autorun: false,
  }
);

deliveryWorker.on("active", (job) => {
  logger.debug(
    { jobId: job.id, deliveryId: job.data.deliveryId },
    "Worker started processing delivery job"
  );
});

deliveryWorker.on("completed", (job) => {
  logger.debug(
    { jobId: job.id, deliveryId: job.data.deliveryId },
    "Worker completed delivery job"
  );
});

deliveryWorker.on("failed", (job, err) => {
  logger.error(
    {
      jobId: job?.id,
      deliveryId: job?.data.deliveryId,
      errorMessage: err.message,
    },
    "Worker job failed with unhandled exception"
  );
});

deliveryWorker.on("error", (err) => {
  logger.error({ errorMessage: err.message }, "Worker connection error");
});
