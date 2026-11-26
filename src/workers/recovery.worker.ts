import { logger } from "../config/logger";
import {
  recoverMissedDeliveries,
  recoverStaleDeliveries,
} from "../modules/deliveries/deliveries.service";

const RECOVERY_INTERVAL_MS = 60 * 1000; // Run every 60 seconds

export async function runRecoveryCheck() {
  try {
    const staleCount = await recoverStaleDeliveries();
    if (staleCount > 0) {
      logger.info(
        { recoveredStaleCount: staleCount },
        "Recovered and re-queued stale processing deliveries"
      );
    }

    const missedCount = await recoverMissedDeliveries();
    if (missedCount > 0) {
      logger.info(
        { recoveredMissedCount: missedCount },
        "Enqueued missed pending/retrying deliveries"
      );
    }
  } catch (error) {
    logger.error(
      { errorMessage: error instanceof Error ? error.message : String(error) },
      "Error running delivery recovery check"
    );
  }
}

export function startRecoveryWorker() {
  logger.info(
    { intervalSeconds: RECOVERY_INTERVAL_MS / 1000 },
    "Delivery recovery loop started"
  );
  void runRecoveryCheck();
  return setInterval(runRecoveryCheck, RECOVERY_INTERVAL_MS);
}
