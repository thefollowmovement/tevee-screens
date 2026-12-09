// Tests QA (T01) : cas limites de la sélection de base et de la base PGlite.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, resolveDatabaseTarget, type DatabaseHandle } from "./client";
import { DatabaseConfigError } from "./database-url";
import * as dbIndex from "./index";
import * as unsafeSystem from "./unsafe-system";
import { appMeta } from "./schema";

const PGLITE_MEMOIRE = { kind: "pglite", dataDir: null } as const;

describe("resolveDatabaseTarget — cas limites", () => {
  it.each([
    ["espaces seuls", "   "],
    ["tabulation et retour à la ligne", "\t\n"],
    ["pglite: suivi d'espaces", "pglite:   "],
    ["pglite:memory entouré d'espaces", "  pglite:memory  "],
    ["pglite:memory://", "pglite:memory://"],
  ])("PGlite en mémoire pour %s", (_nom, valeur) => {
    expect(resolveDatabaseTarget(valeur)).toEqual(PGLITE_MEMOIRE);
  });

  it("retire les espaces autour du dossier PGlite", () => {
    expect(resolveDatabaseTarget("  pglite:  ./.pglite/dev  ")).toEqual({
      kind: "pglite",
      dataDir: "./.pglite/dev",
    });
  });

  it("conserve un dossier PGlite contenant des espaces internes", () => {
    expect(resolveDatabaseTarget("pglite:./mon dossier/base")).toEqual({
      kind: "pglite",
      dataDir: "./mon dossier/base",
    });
  });

  it("retire les espaces autour d'une URL PostgreSQL", () => {
    expect(resolveDatabaseTarget("  postgresql://u:p@db.local:5432/tevee \n")).toEqual({
      kind: "postgres",
      url: "postgresql://u:p@db.local:5432/tevee",
    });
  });

  // Sécurité : une URL de production mal écrite ne doit JAMAIS retomber
  // silencieusement sur une base PGlite en mémoire (perte de données au
  // redémarrage). Seules la valeur vide et le préfixe exact `pglite:` y mènent.
  // T14c : une valeur qui n'est ni postgres(ql):// ni pglite: est désormais
  // refusée (erreur claire) au lieu d'être tentée comme PostgreSQL.
  it.each(["postgres://", "postgres://u:motdepasse@"])(
    "ne retombe pas sur PGlite pour la valeur invalide %j",
    (valeur) => {
      expect(resolveDatabaseTarget(valeur).kind).toBe("postgres");
    },
  );

  it.each(["not-a-url", "mysql://u:p@hote/base", "pglite", "memory", "PGLITE:memory"])(
    "ne retombe pas sur PGlite pour la valeur invalide %j (refusée)",
    (valeur) => {
      expect(() => resolveDatabaseTarget(valeur)).toThrow(DatabaseConfigError);
    },
  );
});

describe("createDatabase — URL PostgreSQL injoignable ou invalide", () => {
  let handle: DatabaseHandle | undefined;

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
  });

  it("n'ouvre aucune connexion à la création (pas d'erreur synchrone)", () => {
    expect(() => {
      handle = createDatabase("postgres://u:motdepasse-factice@127.0.0.1:1/tevee");
    }).not.toThrow();
    expect(handle?.target).toEqual({
      kind: "postgres",
      url: "postgres://u:motdepasse-factice@127.0.0.1:1/tevee",
    });
  });

  it("migrate() échoue proprement (promesse rejetée, sans fuite du mot de passe)", async () => {
    handle = createDatabase("postgres://u:motdepasse-factice@127.0.0.1:1/tevee");
    const erreur = await handle.migrate().then(
      () => null,
      (e: unknown) => e,
    );
    expect(erreur).toBeInstanceOf(Error);
    const texte = [erreur, (erreur as Error).cause]
      .map((e) => (e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e)))
      .join("\n");
    expect(texte).not.toContain("motdepasse-factice");
  }, 15_000);
});

describe("base PGlite — robustesse", () => {
  let handle: DatabaseHandle | undefined;
  let dossier: string | undefined;

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  it("DATABASE_URL vide ou espaces → base PGlite en mémoire utilisable", async () => {
    handle = createDatabase("   ");
    expect(handle.target).toEqual(PGLITE_MEMOIRE);
    await handle.migrate();
    await handle.db.insert(appMeta).values({ key: "k", value: "v" });
    expect(await handle.db.select().from(appMeta)).toHaveLength(1);
  });

  it("utilise process.env.DATABASE_URL quand aucun argument n'est passé", async () => {
    const avant = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = "pglite:memory";
      handle = createDatabase();
      expect(handle.target).toEqual(PGLITE_MEMOIRE);
    } finally {
      if (avant === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = avant;
    }
  });

  it("migrate() est idempotent (deux fois de suite sans erreur ni perte)", async () => {
    handle = createDatabase("pglite:memory", { vierge: true });
    await handle.migrate();
    await handle.db.insert(appMeta).values({ key: "a", value: "1" });
    await handle.migrate();
    expect(await handle.db.select().from(appMeta)).toHaveLength(1);
  });

  it("refuse une clé en double et une valeur nulle (contraintes du schéma)", async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
    await handle.db.insert(appMeta).values({ key: "a", value: "1" });
    await expect(handle.db.insert(appMeta).values({ key: "a", value: "2" })).rejects.toThrow();
    await expect(
      handle.db.insert(appMeta).values({ key: "b", value: null as unknown as string }),
    ).rejects.toThrow();
    const [ligne] = await handle.db.select().from(appMeta).where(eq(appMeta.key, "a"));
    expect(ligne?.value).toBe("1");
  });

  it("stocke updated_at en UTC et le relit au bon instant (fuseau Paris)", async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
    // Instant précis pendant le changement d'heure d'automne (03:00 → 02:00 à Paris).
    const instant = new Date("2026-10-25T00:30:00Z");
    await handle.db.insert(appMeta).values({ key: "t", value: "x", updatedAt: instant });
    const [ligne] = await handle.db.select().from(appMeta);
    expect(ligne?.updatedAt.toISOString()).toBe(instant.toISOString());
  });

  it("valeur par défaut de updated_at = maintenant", async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
    const avant = Date.now();
    await handle.db.insert(appMeta).values({ key: "t", value: "x" });
    const [ligne] = await handle.db.select().from(appMeta);
    const ecart = Math.abs((ligne?.updatedAt.getTime() ?? 0) - avant);
    expect(ecart).toBeLessThan(60_000);
  });

  it("PGlite sur disque : les données survivent à une fermeture/réouverture", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-pglite-"));
    const url = `pglite:${dossier}`;

    handle = createDatabase(url);
    expect(handle.target).toEqual({ kind: "pglite", dataDir: dossier });
    await handle.migrate();
    await handle.db.insert(appMeta).values({ key: "persiste", value: "oui" });
    await handle.close();

    handle = createDatabase(url);
    await handle.migrate();
    const lignes = await handle.db.select().from(appMeta);
    expect(lignes.map((l) => [l.key, l.value])).toEqual([["persiste", "oui"]]);
  }, 30_000);

  it("deux bases en mémoire ouvertes en même temps restent isolées", async () => {
    const a = createDatabase("pglite:memory");
    const b = createDatabase("pglite:memory");
    try {
      await Promise.all([a.migrate(), b.migrate()]);
      await a.db.insert(appMeta).values({ key: "seulement-a", value: "1" });
      expect(await b.db.select().from(appMeta)).toEqual([]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe("point d'entrée src/server/db", () => {
  // T03 : le client brut n'est plus exposé par le point d'entrée « sûr » ;
  // il n'est accessible que via le module explicitement nommé unsafe-system.
  it("expose le schéma mais pas le client Drizzle brut", () => {
    expect(dbIndex.schema.appMeta).toBe(appMeta);
    expect("createDatabase" in dbIndex).toBe(false);
  });

  it("unsafe-system expose createDatabase et resolveDatabaseTarget", () => {
    expect(typeof unsafeSystem.createDatabase).toBe("function");
    expect(typeof unsafeSystem.resolveDatabaseTarget).toBe("function");
    expect(typeof unsafeSystem.getSystemDatabase).toBe("function");
  });
});
