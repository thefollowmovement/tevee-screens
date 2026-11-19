import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { campaigns, clients, media, screens, users } from "./schema";
import { seed } from "./seed";
import { createDatabase } from "./unsafe-system";

describe("données de démonstration (db:seed)", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  it("crée 2 clients, 1 admin, 1 utilisateur par client, 1 écran libre ; relancé, ne duplique rien", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-seed-"));
    const url = `pglite:${dossier}`;
    await seed(url);
    await seed(url);

    const handle = createDatabase(url);
    try {
      const { db } = handle;
      const allClients = await db.select().from(clients);
      expect(allClients.map((c) => c.name).sort()).toEqual(["Boulangerie Martin", "Le Comptoir"]);
      const allUsers = await db.select().from(users);
      expect(allUsers.filter((u) => u.role === "admin")).toHaveLength(1);
      for (const c of allClients) {
        expect(allUsers.filter((u) => u.clientId === c.id)).toHaveLength(1);
      }
      const allScreens = await db.select().from(screens);
      expect(allScreens.filter((s) => s.clientId === null)).toHaveLength(1);
      expect(await db.select().from(media)).toHaveLength(3);
      expect(await db.select().from(campaigns)).toHaveLength(2);
    } finally {
      await handle.close();
    }
  }, 60_000);

  it("refuse une base PostgreSQL sans le drapeau --force-postgres (sans s'y connecter)", async () => {
    await expect(seed("postgres://u:p@127.0.0.1:1/tevee")).rejects.toThrow(/--force-postgres/);
  });
});
