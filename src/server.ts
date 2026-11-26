import "dotenv/config";
import app from "./app";
import { logger } from "./config/logger";

const PORT = Number(process.env.PORT) || 3000;

app.listen(PORT, () => {
  logger.info({ port: PORT }, "Relay API server started");
});
