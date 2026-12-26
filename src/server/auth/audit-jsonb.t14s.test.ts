// T14s : PostgreSQL refuse une moitié d'emoji isolée (`\ud800`) dans un
// `jsonb`. Une ligne d'audit dont les détails en contiennent une (valeur
// imbriquée ou clé) ne doit plus faire échouer l'action : la moitié est
// retirée, la ligne est écrite, le texte relu est bien formé ; les emojis
// complets restent intacts. Sur PGlite (même moteur que la production).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, clients, media } from "@/server/db/schema";
import { removeLoneSurrogatesDeep } from "@/server/text";
import { writeAudit } from "./audit";
import { ValidationError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
});
afterAll(async () => {
  await f.handle.close();
});

const FAMILLE = "👨‍👩‍👧‍👦";
const DRAPEAU = "🇫🇷";

async function relire(action: string) {
  const rows = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, action));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/** Tous les textes (clés et valeurs) d'une valeur JSON. */
function textes(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textes);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [k, ...textes(v)]);
  return [];
}

describe("journal d'audit : moitié d'emoji isolée dans les détails (T14s)", () => {
  it("constat : PostgreSQL refuse bien `\\ud800` dans un jsonb (sinon ce test ne prouverait rien)", async () => {
    await expect(
      f.handle.db.execute(sql`select ${JSON.stringify({ nom: "a\ud800b" })}::jsonb as v`),
    ).rejects.toThrow();
  });

  it("valeur imbriquée et clé avec `\\ud800` : pas d'exception, ligne écrite, texte relu bien formé", async () => {
    await writeAudit(f.handle.db, f.ctx.a, {
      action: "t14s.isolee",
      targetType: "media",
      targetId: f.ids.mediaA,
      clientId: f.ids.A,
      details: {
        name: "Pizza\ud800 du jour",
        "cl\udc00é": "valeur",
        liste: [{ "\ud83d": ["fin\udfff", 3, true, null] }],
        avant: { apres: { profond: "\ud800\ud800x" } },
      },
    });
    const row = await relire("t14s.isolee");
    expect(row.clientId).toBe(f.ids.A);
    expect(row.details).toEqual({
      name: "Pizza du jour",
      "clé": "valeur",
      liste: [{ "": ["fin", 3, true, null] }],
      avant: { apres: { profond: "x" } },
    });
    for (const texte of textes(row.details)) expect(texte.isWellFormed()).toBe(true);
  });

  it("emojis complets (🍕, drapeau, famille) : intacts, en valeur comme en clé", async () => {
    await writeAudit(f.handle.db, f.ctx.admin, {
      action: "t14s.emojis",
      targetType: "client",
      targetId: f.ids.A,
      clientId: f.ids.A,
      details: { name: `🍕 ${DRAPEAU} ${FAMILLE}`, [`🍕${DRAPEAU}`]: [FAMILLE], moitie: `🍕\ud800${FAMILLE}` },
    });
    const row = await relire("t14s.emojis");
    expect(row.details).toEqual({
      name: `🍕 ${DRAPEAU} ${FAMILLE}`,
      [`🍕${DRAPEAU}`]: [FAMILLE],
      moitie: `🍕${FAMILLE}`,
    });
  });

  it("dans une transaction : l'action et sa ligne d'audit sont toutes deux enregistrées", async () => {
    await f.handle.db.transaction(async (tx) => {
      await tx.update(clients).set({ city: "Nantes" }).where(eq(clients.id, f.ids.A));
      await writeAudit(tx, f.ctx.adminAsA, {
        action: "t14s.transaction",
        targetType: "client",
        targetId: f.ids.A,
        clientId: f.ids.A,
        details: { city: "Nantes\udbff" },
      });
    });
    expect((await relire("t14s.transaction")).details).toEqual({ city: "Nantes" });
    const [client] = await f.handle.db.select().from(clients).where(eq(clients.id, f.ids.A));
    expect(client!.city).toBe("Nantes");
  });

  // Règle changée par T14t : un nom saisi avec une moitié isolée est désormais
  // refusé par la validation (avant d'écrire quoi que ce soit), au lieu d'être
  // accepté puis nettoyé dans l'audit. Ce test vérifie le nouveau comportement :
  // jamais d'erreur de la base, rien d'écrit. La robustesse de `writeAudit`
  // reste prouvée par les tests ci-dessus (dont celui en transaction).
  it("une action réelle de la garde (renommer un média) avec une moitié isolée : refus de validation propre, rien d'écrit (T14t)", async () => {
    const avant = (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.update"))).length;
    await expect(f.data.media.update(f.ctx.a, f.ids.mediaA, { name: "Menu\ud800 midi" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.update"))).length).toBe(avant);
    const [m] = await f.handle.db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(m!.name).not.toContain("Menu");
  });
});

describe("removeLoneSurrogatesDeep", () => {
  it("parcourt objets et tableaux, clés comprises, sans toucher aux autres types", () => {
    expect(removeLoneSurrogatesDeep({ "a\ud800": ["b\udc00", 1, false, null, { c: "\ud83d🍕" }] })).toEqual({
      a: ["b", 1, false, null, { c: "🍕" }],
    });
    expect(removeLoneSurrogatesDeep("x\ud800")).toBe("x");
    expect(removeLoneSurrogatesDeep(42)).toBe(42);
    expect(removeLoneSurrogatesDeep(null)).toBeNull();
  });

  it("une clé « __proto__ » reste une clé ordinaire (pas de changement de prototype)", () => {
    const parsed = JSON.parse('{"__proto__": {"pollue": "\\ud800oui"}}') as Record<string, unknown>;
    const clean = removeLoneSurrogatesDeep(parsed);
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect(Object.keys(clean)).toEqual(["__proto__"]);
    expect(JSON.stringify(clean)).toBe('{"__proto__":{"pollue":"oui"}}');
  });
});
