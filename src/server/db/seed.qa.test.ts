// Tests QA (T03) : seed relancé après des modifications faites dans l'app.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("QA seed — jamais dans une vraie base PostgreSQL par accident", () => {
  // Adresse locale fermée (port 1) : aucune base réelle n'est contactée.
  const FAUSSE_BASE = "postgres://demo:demo@127.0.0.1:1/tevee";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["URL PostgreSQL", FAUSSE_BASE, /Refusé/],
    ["URL avec espaces", `  ${FAUSSE_BASE}  `, /Refusé/],
    ["postgresql://", "postgresql://demo@127.0.0.1:1/tevee", /Refusé/],
    // T14c : adresse ni postgres(ql):// ni pglite: (sensible à la casse) → refusée d'emblée.
    ["préfixe PGlite en majuscules (adresse non acceptée)", "PGLITE:memory", /n'est pas une adresse de base acceptée/],
  ])("seed(%s) refusé sans --force-postgres, immédiatement", async (_nom, url, message) => {
    const start = Date.now();
    await expect(seed(url)).rejects.toThrow(message);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("seed() sans argument lit DATABASE_URL et refuse une base PostgreSQL", async () => {
    vi.stubEnv("DATABASE_URL", FAUSSE_BASE);
    await expect(seed()).rejects.toThrow(/Refusé/);
    await expect(seed(undefined, { forcePostgres: false })).rejects.toThrow(/Refusé/);
  });

  it("avec forcePostgres, le garde-fou laisse passer (échec de connexion, pas « Refusé »)", async () => {
    const error = await seed(FAUSSE_BASE, { forcePostgres: true }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeDefined();
    expect(String(error?.message)).not.toMatch(/Refusé/);
  }, 60_000);

  const runScript = (args: string[]) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const racine = path.resolve(import.meta.dirname, "..", "..", "..");
      execFile(
        process.execPath,
        [path.join(racine, "node_modules", "tsx", "dist", "cli.mjs"), "--conditions=react-server", "scripts/seed.ts", ...args],
        { cwd: racine, env: { ...process.env, DATABASE_URL: FAUSSE_BASE }, timeout: 60_000 },
        (err, stdout, stderr) => {
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, output: `${stdout}${stderr}` });
        },
      );
    });

  it("npm run db:seed avec DATABASE_URL PostgreSQL : code de sortie 1 et message clair", async () => {
    const { code, output } = await runScript([]);
    expect(code).toBe(1);
    expect(output).toMatch(/Refusé/);
    expect(output).toMatch(/--force-postgres/);
    expect(output).not.toContain("demo:demo");
  }, 90_000);

  it("npm run db:seed -- --force-postgres : le drapeau est bien transmis (échec de connexion, pas « Refusé »)", async () => {
    const { code, output } = await runScript(["--force-postgres"]);
    expect(code).toBe(1);
    expect(output).not.toMatch(/Refusé/);
  }, 90_000);
});
