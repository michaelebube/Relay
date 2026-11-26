import "dotenv/config";
import { logger } from "./config/logger";
import { deliveryWorker } from "./workers/delivery.worker";
import { startRecoveryWorker } from "./workers/recovery.worker";

logger.info({ queue: deliveryWorker.name }, "Delivery worker started");
void deliveryWorker.run();
startRecoveryWorker();
