// QA T14t : contrôle partagé `hasForbiddenCharacters` sur CHAQUE caractère
// limite (seul, en tête, au milieu, en fin), et `cleanJsonbDeep` sur des
// détails imbriqués (clés et valeurs, tableaux de tableaux, collisions de
// clés, profondeur), avec la preuve par PostgreSQL (PGlite) que le résultat
// est toujours accepté dans un `jsonb`. Coupe par graphèmes du JSON des
// détails (critère 4) : jamais de moitié d'emoji.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { cleanJsonbDeep, hasForbiddenCharacters, truncateGraphemes } from "./text";

/** Caractères qui doivent être refusés dans un texte saisi. */
const INTERDITS: [string, string][] = [
  ["U+0000 (nul)", "\u0000"],
  ["U+0009 (tabulation)", "\u0009"],
  ["U+000A (retour à la ligne)", "\u000a"],
  ["U+001F", "\u001f"],
  ["U+007F (DEL)", "\u007f"],
  ["U+0080 (C1)", "\u0080"],
  ["U+009F (C1)", "\u009f"],
  ["moitié haute seule", "\ud83d"],
  ["moitié basse seule", "\udc4d"],
  ["paire inversée", "\udc4d\ud83d"],
];

/** Caractères qui ne sont PAS des contrôles : jamais une erreur de la base (acceptés par la garde). */
const ADMIS: [string, string][] = [
  ["U+00A0 (espace insécable)", " "],
  ["U+202F (fine insécable)", " "],
  ["U+200B (espace sans chasse)", "​"],
  ["U+FEFF (indicateur d'ordre)", "﻿"],
  ["U+FFFD (caractère de remplacement)", "�"],
  ["emoji ZWJ", "👩🏽‍🍳"],
  ["drapeau", "🇧🇪"],
  ["drapeau de subdivision (étiquettes)", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
  ["touche", "1️⃣"],
  ["caractère hors BMP non emoji", "𝐀"],
  ["U+10FFFF (dernier point de code, paire valide)", "􏿿"],
];

describe("QA T14t — hasForbiddenCharacters, chaque caractère limite à chaque position", () => {
  for (const [nom, c] of INTERDITS) {
    it.each([
      ["seul", c],
      ["en tête", `${c}Menu`],
      ["au milieu", `Me${c}nu`],
      ["en fin", `Menu${c}`],
      ["après un emoji complet", `🍕${c}`],
    ])(`${nom} %s : refusé`, (_pos, texte) => {
      expect(hasForbiddenCharacters(texte)).toBe(true);
    });
  }

  for (const [nom, c] of ADMIS) {
    it(`${nom} : accepté`, () => {
      expect(hasForbiddenCharacters(`Me${c}nu`)).toBe(false);
    });
  }

  it("bornes exactes : U+001F et U+0020, U+007E et U+007F, U+009F et U+00A0", () => {
    expect(hasForbiddenCharacters("\u001f")).toBe(true);
    expect(hasForbiddenCharacters(" ")).toBe(false);
    expect(hasForbiddenCharacters("~")).toBe(false);
    expect(hasForbiddenCharacters("\u007f")).toBe(true);
    expect(hasForbiddenCharacters("\u009f")).toBe(true);
    expect(hasForbiddenCharacters(" ")).toBe(false);
  });

  it("texte très long (100 000 unités) d'emojis valides : réponse rapide, accepté", () => {
    const long = "👨‍👩‍👧🇫🇷".repeat(10_000);
    const t0 = performance.now();
    expect(hasForbiddenCharacters(long)).toBe(false);
    expect(hasForbiddenCharacters(`${long}\ud800`)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("QA T14t — cleanJsonbDeep, imbrication et preuve par PostgreSQL", () => {
  let handle: DatabaseHandle;
  beforeAll(async () => {
    handle = createDatabase("pglite:memory");
  });
  afterAll(async () => {
    await handle.close();
  });

  const toJsonb = async (value: unknown): Promise<{ v: unknown }> => {
    const result = (await handle.db.execute(sql`select ${JSON.stringify(value)}::jsonb as v`)) as unknown as {
      rows: { v: unknown }[];
    };
    return result.rows[0]!;
  };

  it("tous les caractères limites, en clé et en valeur, à 3 niveaux et dans des tableaux de tableaux : accepté par le jsonb", async () => {
    const piege = INTERDITS.map(([, c]) => c).join("") + "\u0000";
    const details = {
      [`k${piege}`]: `v${piege}`,
      liste: [[`a${piege}`, [`b\u0000`, { [`\u0000c\ud800`]: [`d\udc00`] }]], 1, null, true],
      niveau1: { niveau2: { [`niveau3\u0000`]: { ok: "🍕\u0000🇫🇷" } } },
    };
    // Constat : sans nettoyage, PostgreSQL refuse.
    await expect(toJsonb(JSON.parse(JSON.stringify(details)))).rejects.toThrow();
    const clean = cleanJsonbDeep(JSON.parse(JSON.stringify(details)) as typeof details);
    const { v } = await toJsonb(clean);
    const texte = JSON.stringify(v);
    expect(texte).not.toMatch(/\\u0000/);
    expect(texte.isWellFormed()).toBe(true);
    // Les autres contrôles (acceptés par le jsonb) restent ; les emojis aussi.
    expect(v).toMatchObject({ niveau1: { niveau2: { niveau3: { ok: "🍕🇫🇷" } } } });
    expect((v as { liste: unknown[] }).liste[0]).toEqual([
      // Moitié haute puis moitié basse mises bout à bout : une vraie paire (👍), gardée.
      "a\u0009\u000a\u001f\u007f\u0080\u009f👍",
      ["b", { c: ["d"] }],
    ]);
  });

  it("deux clés qui deviennent identiques après nettoyage : pas d'exception, une seule clé gardée", async () => {
    const clean = cleanJsonbDeep({ a: 1, "a\u0000": 2, "\ud800a": 3 } as Record<string, number>);
    expect(Object.keys(clean)).toEqual(["a"]);
    await expect(toJsonb(clean)).resolves.toBeDefined();
  });

  it("clé faite uniquement de caractères retirés : devient la clé vide, acceptée", async () => {
    const clean = cleanJsonbDeep({ "\u0000\ud800": "x" } as Record<string, string>);
    expect(clean).toEqual({ "": "x" });
    await expect(toJsonb(clean)).resolves.toBeDefined();
  });

  it("imbrication profonde (200 niveaux) : nettoyée jusqu'au bout", async () => {
    let value: unknown = "fond\u0000\ud800";
    for (let i = 0; i < 200; i++) value = i % 2 ? [value] : { [`n${i}\u0000`]: value };
    const clean = cleanJsonbDeep(value);
    const texte = JSON.stringify(clean);
    expect(texte).not.toMatch(/\\u0000|\\ud800/);
    expect(texte).toContain('"fond"');
    await expect(toJsonb(clean)).resolves.toBeDefined();
  });
});

describe("QA T14t — coupe du JSON des détails par graphèmes (journal admin, critère 4)", () => {
  it.each([
    ["drapeaux", "🇫🇷"],
    ["famille ZWJ", "👨‍👩‍👧"],
    ["teinte de peau", "👍🏾"],
    ["touche", "1️⃣"],
  ])("détails faits de %s : à chaque limite, texte bien formé, aucun emoji coupé", (_nom, emoji) => {
    const json = JSON.stringify({ nom: emoji.repeat(40) });
    for (let max = 1; max <= 60; max++) {
      const out = truncateGraphemes(json, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out.isWellFormed()).toBe(true);
      // Ce qui reste après le préfixe `{"nom":"` n'est fait que d'emojis entiers.
      const corps = out.slice('{"nom":"'.length);
      expect(corps.replaceAll(emoji, "")).toBe("");
    }
  });
});
