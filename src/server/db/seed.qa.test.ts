// Tests QA (T03) : seed relancé après des modifications faites dans l'app.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { crossClientLinks, snapshotCounts } from "@/server/auth/qa-helpers";
import { clients, screenItems, screens, users } from "./schema";
import { seed } from "./seed";
import { createDatabase } from "./unsafe-system";

describe("QA seed — relancé après modification des données", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  it("ne réécrit pas les modifications, ne duplique rien, ne mélange pas les clients", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-seed-qa-"));
    const url = `pglite:${dossier}`;
    await seed(url);

    let handle = createDatabase(url);
    let first: Record<string, number>;
    try {
      const { db } = handle;
      first = await snapshotCounts(db);
      // Modifications « comme dans l'app » entre deux seeds :
      await db.update(clients).set({ name: "Le Comptoir (renommé)", active: false }).where(eq(clients.id, "demo-client-comptoir"));
      await db.update(users).set({ email: "nouvel-email@lecomptoir.example.com" }).where(eq(users.id, "demo-user-comptoir"));
      // un autre compte prend l'ancien e-mail de démonstration
      await db.insert(users).values({ id: "autre", email: "gerant@lecomptoir.example.com", name: "Autre", role: "client", clientId: "demo-client-comptoir" });
      // l'écran libre est supprimé puis un autre prend son display_id Xibo
      await db.delete(screens).where(eq(screens.id, "demo-screen-non-attribue"));
      await db.insert(screens).values({ id: "autre-ecran", name: "Remplaçant", xiboDisplayId: 4 });
      // un élément de playlist est retiré
      await db.delete(screenItems).where(eq(screenItems.id, "demo-item-martin-1"));
    } finally {
      await handle.close();
    }

    await seed(url);
    await seed(url);

    handle = createDatabase(url);
    try {
      const { db } = handle;
      const after = await snapshotCounts(db);
      expect(after.clients).toBe(first.clients);
      expect(after.media).toBe(first.media);
      expect(after.campaigns).toBe(first.campaigns);
      expect(after.users).toBe(first.users + 1);
      // l'écran remplaçant garde le display_id 4, pas de doublon
      expect(after.screens).toBe(first.screens);
      const [comptoir] = await db.select().from(clients).where(eq(clients.id, "demo-client-comptoir"));
      expect(comptoir).toMatchObject({ name: "Le Comptoir (renommé)", active: false });
      const [u] = await db.select().from(users).where(eq(users.id, "demo-user-comptoir"));
      expect(u!.email).toBe("nouvel-email@lecomptoir.example.com");
      expect(await crossClientLinks(db)).toEqual([]);
    } finally {
      await handle.close();
    }
  }, 120_000);
});
