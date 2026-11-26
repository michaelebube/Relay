import { inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { clients } from "../../src/db/schema";
import { createApiKey } from "../../src/modules/api-keys/services";

const createdTestClientIds: string[] = [];

/**
 * Deletes only the test clients created during test runs (and via ON DELETE CASCADE,
 * all of their API keys, endpoints, subscriptions, events, deliveries, and attempts).
 * Leaves your manually seeded dev clients in `relay_db` untouched!
 */
export async function resetDatabase() {
  if (createdTestClientIds.length > 0) {
    await db
      .delete(clients)
      .where(inArray(clients.id, createdTestClientIds));
    createdTestClientIds.length = 0;
  }
}

/**
 * Helper to create a test client and generate a valid API key in one call.
 */
export async function createTestClientWithKey(name = "TestClient") {
  const [client] = await db
    .insert(clients)
    .values({ name })
    .returning();

  createdTestClientIds.push(client.id);

  const apiKey = await createApiKey(client.id, `${name} Key`);

  return {
    client,
    apiKey,
    rawKey: apiKey.rawKey,
  };
}
