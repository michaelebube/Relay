import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

export interface RecordedWebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: any;
  receivedAt: Date;
}

export interface ReceiverBehavior {
  status?: number;
  delayMs?: number;
  responseBody?: Record<string, unknown>;
}

/**
 * Spins up an ephemeral local HTTP server on a random free OS port (port 0)
 * to act as a customer's webhook destination during integration tests.
 */
export async function startTestReceiver() {
  const app = express();
  const requests: RecordedWebhookRequest[] = [];
  let behavior: ReceiverBehavior = {
    status: 200,
    delayMs: 0,
    responseBody: { received: true },
  };

  // Capture the exact raw body string so tests can verify HMAC-SHA256 signatures
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString("utf8");
      },
    })
  );

  app.post("/webhooks/{*splat}", async (req: any, res) => {
    requests.push({
      headers: req.headers,
      rawBody: req.rawBody ?? JSON.stringify(req.body),
      body: req.body,
      receivedAt: new Date(),
    });

    if (behavior.delayMs && behavior.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
    }

    const status = behavior.status ?? 200;
    return res.status(status).json(
      behavior.responseBody ?? {
        received: status >= 200 && status < 300,
        status,
      }
    );
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    url: `${baseUrl}/webhooks/test`,
    requests,
    setBehavior(nextBehavior: ReceiverBehavior) {
      behavior = { ...behavior, ...nextBehavior };
    },
    clearRequests() {
      requests.length = 0;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
