// QA T14l — nom d'écran venu de Xibo : moitiés d'emoji isolées (substituts
// UTF-16 seuls) retirées avant le reste du nettoyage. Cas limites non couverts
// par le développeur : moitiés intercalées autour de la coupure à 200 (elles
// ne comptent pas), bornes de la plage des substituts, moitié isolée suivie
// d'un caractère de contrôle ou d'une espace, emojis à séquence de balises
// (drapeau d'Angleterre), keycaps, propriétés générales sur des noms générés
// (bien formé, ≤ 200, idempotent), et synchro contre le Xibo simulé.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { screens } from "@/server/db/schema";
import { cleanXiboScreenName, syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HIGH = "\ud83e"; // 1re moitié de U+1F950 (croissant)
const LOW = "\udd50"; // 2de moitié de U+1F950
const CROISSANT = "\u{1F950}";
const FLAG_FR = "\u{1F1EB}\u{1F1F7}";
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}";
const THUMB_SKIN = "\u{1F44D}\u{1F3FD}";
/** Drapeau d'Angleterre : drapeau noir + 5 balises (toutes hors BMP) + balise de fin. */
const ENGLAND = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
const KEYCAP_1 = "1️⃣";
const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f؜​‎‏‪-‮⁠⁦-⁩﻿]/;

describe("QA T14l — cleanXiboScreenName, moitiés isolées et coupure à 200", () => {
  it("moitiés intercalées entre 250 lettres : les 200 premières lettres restent (les moitiés ne comptent pas)", () => {
    expect(cleanXiboScreenName(`x${HIGH}`.repeat(250))).toBe("x".repeat(200));
    expect(cleanXiboScreenName(`${LOW}x`.repeat(250))).toBe("x".repeat(200));
  });

  it("nom de 200 unités pile une fois les moitiés retirées : gardé en entier, emoji final compris", () => {
    const raw = `${HIGH}`.repeat(20) + "x".repeat(198) + LOW.repeat(5) + CROISSANT + HIGH;
    expect(raw.length).toBeGreaterThan(200);
    const cleaned = cleanXiboScreenName(raw);
    expect(cleaned).toBe("x".repeat(198) + CROISSANT);
    expect(cleaned.length).toBe(200);
  });

  it("moitié isolée juste avant la limite puis drapeau à cheval : drapeau retiré entier, rien de cassé", () => {
    const cleaned = cleanXiboScreenName("x".repeat(197) + HIGH + FLAG_FR + LOW);
    expect(cleaned).toBe("x".repeat(197));
    expect(wellFormed(cleaned)).toBe(true);
  });

  it("drapeau d'Angleterre (séquence de balises) et keycap près de la limite : jamais coupés, jamais pris pour des moitiés", () => {
    expect(ENGLAND.length).toBe(14);
    const exact = "x".repeat(186) + ENGLAND;
    expect(cleanXiboScreenName(HIGH + exact + LOW)).toBe(exact);
    expect(cleanXiboScreenName("x".repeat(187) + ENGLAND)).toBe("x".repeat(187));
    expect(cleanXiboScreenName(`Bar ${LOW}${ENGLAND}${HIGH} ${KEYCAP_1}`)).toBe(`Bar ${ENGLAND} ${KEYCAP_1}`);
  });

  it("premier graphème plus long que 200 (lettre + accents) suivi d'une moitié isolée : coupé sur un point de code, bien formé", () => {
    const cleaned = cleanXiboScreenName("e" + "́".repeat(300) + HIGH);
    expect(cleaned).toBe("e" + "́".repeat(199));
    expect(wellFormed(cleaned)).toBe(true);
  });
});

describe("QA T14l — cleanXiboScreenName, moitiés isolées et reste du nettoyage", () => {
  it.each([
    ["suivie d'un caractère de contrôle", `Vitrine${HIGH}\u0000Bar`, "Vitrine Bar"],
    ["précédée d'un caractère de contrôle", `Vitrine\u0007${LOW}Bar`, "Vitrine Bar"],
    ["entre deux contrôles", `A\u0000${HIGH}\u0000B`, "A B"],
    ["contrôle entre deux moitiés (pas de faux emoji)", `A${HIGH}\u0001${LOW}B`, "A B"],
    ["tabulation et retour à la ligne", `A${HIGH}\t${LOW}\n B`, "A B"],
    ["autour d'une marque de direction", `${HIGH}‮Vitrine${LOW}`, "Vitrine"],
    ["entre une lettre et son accent", `e${HIGH}́te`, "éte"],
    ["au bord d'une espace finale", `Vitrine ${HIGH}`, "Vitrine"],
    ["au bord d'une espace initiale", `${LOW} Vitrine`, "Vitrine"],
  ])("moitié isolée %s", (_label, raw, expected) => {
    const cleaned = cleanXiboScreenName(raw);
    expect(cleaned).toBe(expected);
    expect(wellFormed(cleaned)).toBe(true);
  });

  it("bornes de la plage : D800, DBFF, DC00, DFFF seuls retirés ; les paires extrêmes (U+10000, U+10FFFF) gardées", () => {
    for (const unit of ["\ud800", "\udbff", "\udc00", "\udfff"]) {
      expect(cleanXiboScreenName(`A${unit}B`), unit.charCodeAt(0).toString(16)).toBe("AB");
    }
    expect(cleanXiboScreenName("A𐀀B")).toBe("A\u{10000}B");
    expect(cleanXiboScreenName("A􏿿B")).toBe("A\u{10FFFF}B");
    // Juste hors de la plage : non touchés.
    expect(cleanXiboScreenName("A퟿BC")).toBe("A퟿BC");
  });

  it("emojis entiers de toutes sortes, entourés de moitiés isolées : seuls les emojis restent", () => {
    const emojis = [CROISSANT, FLAG_FR, FAMILY, THUMB_SKIN, ENGLAND, KEYCAP_1];
    const raw = emojis.map((e) => `${LOW}${e}${HIGH}`).join(" ");
    expect(cleanXiboScreenName(raw)).toBe(emojis.join(" "));
  });

  it("noms générés (graine fixe) : bien formés, ≤ 200, sans caractère interdit, sans espace aux bords, idempotents", () => {
    let seed = 0x7e5;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pieces = [HIGH, LOW, "\ud800", "\udfff", CROISSANT, FLAG_FR, FAMILY, THUMB_SKIN, ENGLAND, KEYCAP_1, "x", "é", " ", "\u0000", "​", "‮", "́", "﻿", "\t"];
    for (let i = 0; i < 400; i++) {
      const length = Math.floor(rand() * 260);
      let raw = "";
      for (let j = 0; j < length; j++) raw += pieces[Math.floor(rand() * pieces.length)];
      const cleaned = cleanXiboScreenName(raw);
      expect(wellFormed(cleaned), JSON.stringify(raw)).toBe(true);
      expect(cleaned.length).toBeLessThanOrEqual(200);
      expect(cleaned).not.toMatch(FORBIDDEN);
      expect(cleaned).toBe(cleaned.trim());
      expect(cleanXiboScreenName(cleaned), JSON.stringify(raw)).toBe(cleaned);
      // Retirer les moitiés avant d'appeler ne change rien : elles ne comptent pour rien.
      expect(cleanXiboScreenName(raw.replace(/[\ud800-\udfff]/gu, ""))).toBe(cleaned);
    }
  });

  it("un million de moitiés isolées : vide, rapidement", () => {
    const started = Date.now();
    expect(cleanXiboScreenName(HIGH.repeat(1_000_000))).toBe("");
    expect(cleanXiboScreenName(LOW.repeat(1_000_000) + "Vitrine")).toBe("Vitrine");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("QA T14l — synchro contre le Xibo simulé : moitiés isolées", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const addDisplay = (displayId: number, name: unknown) => {
    const model = b.mock.state.displays.get(1)!;
    b.mock.state.displays.set(displayId, { ...model, displayId, display: name as string });
  };

  it("noms enregistrés bien formés (relus en base) ; moitiés + contrôles seuls → nom de repli ; 200 pile après retrait", async () => {
    addDisplay(80, `${HIGH}\u0000${LOW}`);
    addDisplay(81, `${LOW}`.repeat(30) + "x".repeat(198) + CROISSANT + HIGH);
    addDisplay(82, `Bar ${LOW}${ENGLAND}${HIGH} ${FAMILY}`);
    addDisplay(83, `‮${HIGH} ​ ${LOW}﻿`);
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true });
    const rows = new Map((await b.handle.db.select().from(screens)).map((r) => [r.xiboDisplayId, r.name]));
    expect(rows.get(80)).toBe("Écran Xibo 80");
    expect(rows.get(81)).toBe("x".repeat(198) + CROISSANT);
    expect(rows.get(82)).toBe(`Bar ${ENGLAND} ${FAMILY}`);
    expect(rows.get(83)).toBe("Écran Xibo 83");
    for (const name of rows.values()) {
      expect(name).not.toContain("�");
      expect(wellFormed(name)).toBe(true);
    }
  });

  it("nom déjà enregistré : un nouveau tour de synchro avec moitiés isolées ne le change pas (le nom n'est écrit qu'à la création)", async () => {
    addDisplay(84, "Vitrine");
    await syncScreens(b.deps);
    addDisplay(84, `Vitrine ${HIGH}`);
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const row = (await b.handle.db.select().from(screens)).find((r) => r.xiboDisplayId === 84);
    expect(row!.name).toBe("Vitrine");
  });
});
