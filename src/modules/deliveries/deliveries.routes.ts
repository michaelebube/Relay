import { Router } from "express";
import { authenticateMiddleware } from "../../middleware/authenticate";
import { replayDeliveryHandler } from "./deliveries.controller";

const router = Router();

router.use(authenticateMiddleware);

router.post("/:id/replay", replayDeliveryHandler);

export { router as deliveriesRouter };
