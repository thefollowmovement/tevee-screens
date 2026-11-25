import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth } from "@/server/auth/better-auth";
import { createAuthService } from "@/server/auth/session";
import { accounts, campaigns, clients, media, restaurants, screens, users } from "./schema";
import { DEMO_PASSWORD, seed } from "./seed";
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
      // T15a1 : restaurants de démonstration (Le Comptoir en a deux), chaque
      // écran attribué dans un restaurant de SON client, l'écran libre sans restaurant.
      const allRestaurants = await db.select().from(restaurants);
      const byClient = (name: string) => {
        const client = allClients.find((c) => c.name === name)!;
        return allRestaurants.filter((r) => r.clientId === client.id);
      };
      expect(byClient("Le Comptoir")).toHaveLength(2);
      expect(byClient("Boulangerie Martin")).toHaveLength(1);
      for (const screen of allScreens) {
        if (screen.clientId === null) {
          expect(screen.restaurantId).toBeNull();
        } else {
          const restaurant = allRestaurants.find((r) => r.id === screen.restaurantId);
          expect(restaurant?.clientId).toBe(screen.clientId);
        }
      }
      expect(new Set(allScreens.filter((s) => s.clientId === byClient("Le Comptoir")[0]!.clientId).map((s) => s.restaurantId)).size).toBe(2);
      expect(await db.select().from(media)).toHaveLength(3);
      expect(await db.select().from(campaigns)).toHaveLength(2);
    } finally {
      await handle.close();
    }
  }, 60_000);

  it("T04 : les comptes de démo se connectent avec le mot de passe de démo (PGlite seulement)", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-seed-"));
    const url = `pglite:${dossier}`;
    const result = await seed(url);
    expect(result.demoPasswords).toBe(true);
    const handle = createDatabase(url);
    try {
      const auth = createAuth(handle.db);
      const service = createAuthService({ db: handle.db, auth });
      for (const [email, home] of [
        ["admin@example.com", "/admin"],
        ["gerant@lecomptoir.example.com", "/ecrans"],
        ["contact@boulangerie-martin.example.com", "/ecrans"],
      ] as const) {
        const login = await service.signIn({ email, password: DEMO_PASSWORD, ip: "127.0.0.1" });
        expect(login.ok && login.home).toBe(home);
      }
      const hashes = await handle.db.select({ password: accounts.password }).from(accounts);
      expect(hashes).toHaveLength(3);
      for (const { password } of hashes) expect(password).not.toContain(DEMO_PASSWORD);
    } finally {
      await handle.close();
    }
  }, 60_000);

  it("T04 : crée le dossier parent de la base PGlite s'il manque", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-seed-"));
    const url = `pglite:${path.join(dossier, "sous", "dossier", "base")}`;
    await expect(seed(url)).resolves.toMatchObject({ clients: 2 });
  }, 60_000);

  it("refuse une base PostgreSQL sans le drapeau --force-postgres (sans s'y connecter)", async () => {
    await expect(seed("postgres://u:p@127.0.0.1:1/tevee")).rejects.toThrow(/--force-postgres/);
  });
});
