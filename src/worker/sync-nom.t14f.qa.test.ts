// QA T14f — nom d'écran venu de Xibo : cas limites non couverts par le
// développeur (emoji composés, surrogates isolés, coupure à 200 caractères au
// milieu d'un emoji, séparateurs Unicode, nom déjà en base non réécrit).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { screens } from "@/server/db/schema";
import type { XiboClient, XiboDisplay } from "@/server/xibo";
import { cleanXiboScreenName, syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;
const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

describe("QA T14f — cleanXiboScreenName", () => {
  it.each([
    ["famille (ZWJ)", "Salle \u{1F468}‍\u{1F469}‍\u{1F467}"],
    ["drapeau", "Terrasse \u{1F1EB}\u{1F1F7}"],
    ["couleur de peau", "Accueil \u{1F44D}\u{1F3FD}"],
    ["sélecteur de variante", "Café ☕️"],
    ["écriture arabe (sans contrôle)", "شاشة 1"],
    ["hébreu", "מסך ראשי"],
    ["CJK", "スクリーン"],
  ])("emoji / écritures gardés : %s", (_label, name) => {
    expect(cleanXiboScreenName(name)).toBe(name);
  });

  it("séparateurs Unicode (U+2028, U+2029, espace insécable, U+3000) → une espace", () => {
    expect(cleanXiboScreenName("A B C D　E")).toBe("A B C D E");
  });

  it("seulement des caractères retirés, toutes familles mêlées → vide (repli)", () => {
    expect(cleanXiboScreenName("\u0000\u001f\u007f\u0080\u009f‎‏‪‫‬‭‮⁦⁧⁨⁩")).toBe("");
    expect(cleanXiboScreenName("   ﻿　")).toBe("");
  });

  it("chaque caractère de la plage C1 (U+0080–U+009F) disparaît", () => {
    for (let c = 0x80; c <= 0x9f; c++) {
      expect(cleanXiboScreenName(`A${String.fromCharCode(c)}B`), c.toString(16)).toBe("A B");
    }
  });

  it("caractères voisins des plages retirées gardés (U+00A1, U+200D ZWJ)", () => {
    expect(cleanXiboScreenName("¡Hola!")).toBe("¡Hola!");
    expect(cleanXiboScreenName("a‍b")).toBe("a‍b");
  });

  it("moitié d'emoji isolée et caractère de direction (U+202E) retirés : pas d'exception, reste « Vitrine » bien formé (T14l)", () => {
    expect(() => cleanXiboScreenName("Vitrine \ud800")).not.toThrow();
    expect(cleanXiboScreenName("Vitrine \ud800‮")).not.toMatch(FORBIDDEN);
    expect(cleanXiboScreenName("Vitrine \ud800‮")).toBe("Vitrine");
    expect(cleanXiboScreenName("Vitrine \ud800").isWellFormed()).toBe(true);
  });

  it("longueur : exactement 200 unités gardées, 201 coupées", () => {
    expect(cleanXiboScreenName("x".repeat(200))).toBe("x".repeat(200));
    expect(cleanXiboScreenName("x".repeat(201))).toBe("x".repeat(200));
  });

  it("coupure à 200 qui tombe juste avant une espace : pas d'espace finale", () => {
    expect(cleanXiboScreenName(`${"x".repeat(199)} y`)).toBe("x".repeat(199));
  });

  // Corrigé en T14k (coupure sur une frontière de graphème) ; avant, `.slice(0, 200)`
  // laissait une moitié de surrogate, enregistrée par PostgreSQL comme « � ».
  it("coupure à 200 au milieu d'un emoji : nom bien formé (pas de moitié d'emoji)", () => {
    const cleaned = cleanXiboScreenName(`${"x".repeat(199)}\u{1F950}`);
    expect(wellFormed(cleaned)).toBe(true);
  });
});

describe("QA T14f — synchro : noms piégés enregistrés", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const display = (displayId: number, name: unknown) => ({
    displayId,
    display: name,
    licensed: 1,
    loggedIn: 1,
    lastAccessed: Math.floor(Date.now() / 1000) - 10,
    mediaInventoryStatus: 1,
  });
  const xiboWith = (list: unknown[]) => ({ listDisplays: async () => list as XiboDisplay[] }) as unknown as XiboClient;

  it("surrogate isolé, nom non textuel, emoji : la synchro réussit, chaque écran a un nom sans contrôle", async () => {
    const result = await syncScreens({
      ...b.deps,
      xibo: xiboWith([
        display(70, "Vitrine \ud800"),
        display(71, { nom: "objet" }),
        display(72, null),
        display(73, "\u{1F950} Croissants \u{1F1EB}\u{1F1F7}"),
        display(74, "‮‮‮"),
        display(75, "𐀀\u0000"),
      ]),
    });
    expect(result).toMatchObject({ ok: true });
    const rows = new Map((await b.handle.db.select().from(screens)).map((r) => [r.xiboDisplayId, r.name]));
    expect(rows.get(71)).toBe("Écran Xibo 71");
    expect(rows.get(72)).toBe("Écran Xibo 72");
    expect(rows.get(73)).toBe("\u{1F950} Croissants \u{1F1EB}\u{1F1F7}");
    expect(rows.get(74)).toBe("Écran Xibo 74");
    expect(rows.get(75)).toBe("\u{10000}");
    expect(rows.get(70)?.startsWith("Vitrine")).toBe(true);
    for (const name of rows.values()) {
      expect(name).not.toMatch(FORBIDDEN);
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it("deux écrans au même nom piégé : deux lignes distinctes, même nom nettoyé", async () => {
    await syncScreens({ ...b.deps, xibo: xiboWith([display(80, "‮Salle"), display(81, "Salle‏")]) });
    const rows = await b.handle.db.select().from(screens);
    const names = rows.filter((r) => r.xiboDisplayId === 80 || r.xiboDisplayId === 81).map((r) => r.name);
    expect(names).toEqual(["Salle", "Salle"]);
  });

  it("nom déjà en base : une synchro suivante avec un nom piégé ne le réécrit pas", async () => {
    await syncScreens({ ...b.deps, xibo: xiboWith([display(90, "Comptoir")]) });
    await syncScreens({ ...b.deps, xibo: xiboWith([display(90, "‮Comptoir\u0000piégé")]) });
    const [row] = await b.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, 90));
    expect(row!.name).toBe("Comptoir");
  });
});
