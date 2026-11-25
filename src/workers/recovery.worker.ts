import {
  recoverMissedDeliveries,
  recoverStaleDeliveries,
} from "../modules/deliveries/deliveries.service";

const RECOVERY_INTERVAL_MS = 60 * 1000; // Run every 60 seconds

export async function runRecoveryCheck() {
  try {
    const staleCount = await recoverStaleDeliveries();
    if (staleCount > 0) {
      console.log(
        `[Recovery] Recovered and re-queued ${staleCount} stale 'processing' deliveries.`
      );
    }

    const missedCount = await recoverMissedDeliveries();
    if (missedCount > 0) {
      console.log(
        `[Recovery] Enqueued ${missedCount} missed 'pending'/'retrying' deliveries.`
      );
    }
  } catch (error) {
    console.error("[Recovery] Error running delivery recovery:", error);
  }
}

export function startRecoveryWorker() {
  console.log(
    `[Recovery] Delivery recovery loop started (checking every ${RECOVERY_INTERVAL_MS / 1000}s)`
  );
  void runRecoveryCheck();
  return setInterval(runRecoveryCheck, RECOVERY_INTERVAL_MS);
}
