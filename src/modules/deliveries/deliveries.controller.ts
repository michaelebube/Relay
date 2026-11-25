import { Request, Response } from "express";
import { z } from "zod";
import { getClientId } from "../../middleware/authenticate";
import { replayDelivery } from "./deliveries.service";

const uuidParamSchema = z.uuid("Invalid delivery ID format");

export async function replayDeliveryHandler(req: Request, res: Response) {
  const clientId = getClientId(req);

  const idParsed = uuidParamSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: "Invalid delivery ID format" });
  }

  const result = await replayDelivery(clientId, idParsed.data);

  if (result.outcome === "not_found") {
    return res.status(404).json({ error: "Delivery not found" });
  }

  if (result.outcome === "not_eligible") {
    return res.status(400).json({
      error: `Only failed deliveries can be replayed (current status: '${result.currentStatus}')`,
    });
  }

  return res.status(202).json({
    message: "Delivery replay queued",
    data: result.delivery,
  });
}
