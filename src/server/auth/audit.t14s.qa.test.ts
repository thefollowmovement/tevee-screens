// QA T14s (critère 4) : une moitié d'emoji isolée dans les détails d'une ligne
// d'audit ne doit plus faire échouer l'action. Cas limites : tableaux
// imbriqués, clés « __proto__ » / « constructor », clés en double après
// nettoyage, valeurs non-chaîne, `toJSON`, actions réelles de la garde
// (transaction complète). PGlite, même moteur que la production.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, media, restaurants, screens } from "@/server/db/schema";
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

const audit = (action: string, details: Record<string, unknown>) =>
  writeAudit(f.handle.db, f.ctx.a, { action, targetType: "media", targetId: f.ids.mediaA, clientId: f.ids.A, details });

describe("QA T14s — writeAudit : moitiés d'emoji isolées, cas limites", () => {
  it("tableaux profondément imbriqués et tableaux d'objets à clés mal formées", async () => {
    await audit("qa.t14s.tableaux", {
      t: [[["\ud800"], ["a\udc00b", ["􏿿", "🍕\ud83d"]]], [{ "\udfffk": [{ "k\ud800": "v\udc00" }] }]],
    });
    const row = await relire("qa.t14s.tableaux");
    // « 􏿿 » est une PAIRE complète (U+10FFFF) : elle reste.
    expect(row.details).toEqual({ t: [[[""], ["ab", ["􏿿", "🍕"]]], [{ k: [{ k: "v" }] }]] });
    for (const t of textes(row.details)) expect(t.isWellFormed()).toBe(true);
  });

  it("moitiés inversées (bas puis haut) : toutes deux retirées", async () => {
    await audit("qa.t14s.inverse", { v: "x\udc00\ud800y", w: "\udc00😀" });
    // « \udc00 » seul est retiré ; « 😀 » forme 😀 et reste.
    expect((await relire("qa.t14s.inverse")).details).toEqual({ v: "xy", w: "😀" });
  });

  it("clés « __proto__ », « constructor », « prototype » (avec moitié isolée) : clés ordinaires, sans pollution", async () => {
    await audit("qa.t14s.proto", {
      ["__proto__\ud800"]: { admin: true },
      ["constructor\udc00"]: { prototype: { pollue: "oui\ud800" } },
    });
    const row = await relire("qa.t14s.proto");
    expect(Object.keys(row.details as object).sort()).toEqual(["__proto__", "constructor"]);
    expect(JSON.stringify(row.details)).toContain('"__proto__":{"admin":true}');
    expect(JSON.stringify(row.details)).toContain('"constructor":{"prototype":{"pollue":"oui"}}');
    // Aucune pollution du prototype global.
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(({} as Record<string, unknown>).pollue).toBeUndefined();
  });

  it("clé « __proto__ » venue d'un vrai JSON (JSON.parse) : écrite telle quelle, prototype intact", async () => {
    const details = JSON.parse('{"__proto__": {"role": "admin\\ud800"}, "x": 1}') as Record<string, unknown>;
    await audit("qa.t14s.proto-json", details);
    const row = await relire("qa.t14s.proto-json");
    expect((row.details as Record<string, unknown>).x).toBe(1);
    expect(JSON.stringify(row.details)).toContain('"__proto__":{"role":"admin"}');
    expect(Object.prototype.hasOwnProperty.call(row.details, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).role).toBeUndefined();
  });

  it("deux clés qui se confondent après nettoyage : une seule clé, la dernière l'emporte, pas d'erreur", async () => {
    await audit("qa.t14s.doublon", { "a\ud800": 1, a: 2, "b": "premier", "b\udc00": "dernier" });
    expect((await relire("qa.t14s.doublon")).details).toEqual({ a: 2, b: "dernier" });
  });

  it("clé réduite à une moitié isolée : devient la clé vide, valeur conservée", async () => {
    await audit("qa.t14s.cle-vide", { "\ud800": "v", "\udc00": { "\udbff": 1 } });
    const row = await relire("qa.t14s.cle-vide");
    expect(row.details).toEqual({ "": { "": 1 } });
  });

  it("valeurs non-chaîne : nombres, booléens, null, NaN/Infinity, undefined, Date, toJSON mal formé", async () => {
    const date = new Date("2026-03-29T01:30:00Z");
    await audit("qa.t14s.types", {
      n: 0,
      neg: -1.5,
      big: Number.MAX_SAFE_INTEGER,
      vrai: true,
      faux: false,
      nul: null,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      absent: undefined,
      date,
      perso: { toJSON: () => "toJSON\ud800" },
      liste: [undefined, () => 1, 2],
      vide: {},
      tab: [],
    });
    const row = await relire("qa.t14s.types");
    expect(row.details).toEqual({
      n: 0,
      neg: -1.5,
      big: Number.MAX_SAFE_INTEGER,
      vrai: true,
      faux: false,
      nul: null,
      nan: null,
      inf: null,
      date: "2026-03-29T01:30:00.000Z",
      perso: "toJSON",
      liste: [null, null, 2],
      vide: {},
      tab: [],
    });
  });

  it("détails vides ou absents : ligne écrite avec {}", async () => {
    await writeAudit(f.handle.db, f.ctx.a, {
      action: "qa.t14s.absents",
      targetType: "media",
      targetId: null,
      clientId: f.ids.A,
    });
    expect((await relire("qa.t14s.absents")).details).toEqual({});
  });

  it("l'objet passé par l'appelant n'est pas modifié (copie)", async () => {
    const details = { name: "x\ud800", sous: { k: ["\udc00"] } };
    await audit("qa.t14s.copie", details);
    expect(details).toEqual({ name: "x\ud800", sous: { k: ["\udc00"] } });
  });

  it("gros détail (2 000 moitiés isolées mêlées à des emojis) : écrit, emojis intacts", async () => {
    const valeur = "🍕\ud800".repeat(2000);
    await audit("qa.t14s.gros", { valeur });
    expect((await relire("qa.t14s.gros")).details).toEqual({ valeur: "🍕".repeat(2000) });
  });
});

describe("QA T14s — actions réelles de la garde avec un détail mal formé", () => {
  // Règle changée par T14t : un nom saisi avec une moitié d'emoji isolée est
  // désormais refusé par la validation (rien n'est écrit, ni la ligne ni
  // l'audit) au lieu d'être accepté puis nettoyé. Les deux tests ci-dessous
  // vérifient ce nouveau comportement, sans erreur de la base.
  it("renommer un restaurant (client A) avec une moitié isolée : refus de validation propre, rien d'écrit (T14t)", async () => {
    const avant = (await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, f.ids.restaurantA))).length;
    await expect(f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, "Côté\ud800 Mer 🌊")).rejects.toBeInstanceOf(
      ValidationError,
    );
    const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, f.ids.restaurantA));
    expect(row!.name).not.toContain("Mer");
    expect(row!.name.isWellFormed()).toBe(true);
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, f.ids.restaurantA));
    expect(audits.length).toBe(avant);
  });

  it("renommer un écran via l'admin dans l'espace de A avec une moitié isolée : refus de validation propre, rien d'écrit (T14t)", async () => {
    const avant = (await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, f.ids.screenA))).length;
    await expect(
      f.data.screens.update(f.ctx.adminAsA, f.ids.screenA, { name: "Vitrine\udc00 🍕" }),
    ).rejects.toBeInstanceOf(ValidationError);
    const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA));
    expect(row!.name).not.toContain("🍕");
    expect(row!.name.isWellFormed()).toBe(true);
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, f.ids.screenA));
    expect(audits.length).toBe(avant);
  });

  it("le client B ne peut toujours pas renommer le média de A (isolation inchangée), aucune ligne d'audit", async () => {
    const avant = (await f.handle.db.select().from(auditLog)).length;
    await expect(f.data.media.update(f.ctx.b, f.ids.mediaA, { name: "Pirate\ud800" })).rejects.toThrow();
    const [m] = await f.handle.db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(m!.name).not.toContain("Pirate");
    expect((await f.handle.db.select().from(auditLog)).length).toBe(avant);
  });
});
