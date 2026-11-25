import "dotenv/config";
import { deliveryWorker } from "./workers/delivery.worker";
import { startRecoveryWorker } from "./workers/recovery.worker";

console.log(`Delivery worker started (queue: ${deliveryWorker.name})`);
startRecoveryWorker();
