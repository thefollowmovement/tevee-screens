// QA T14k — nom d'écran venu de Xibo : coupure à 200 unités UTF-16 sur une
// frontière de graphème, caractères invisibles retirés. Cas limites non
// couverts par le développeur (Hangul, indicateurs régionaux impairs, chaîne
// ZWJ plus longue que la limite, invisibles au milieu d'un emoji composé,
// propriétés générales sur des noms générés) + synchro contre le Xibo simulé
// (nom fait seulement d'invisibles → nom de repli ; nom long → coupé proprement).
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { screens } from "@/server/db/schema";
import { cleanXiboScreenName, syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
/** Caractères qui ne doivent jamais rester dans un nom enregistré. */
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f؜​‎‏‪-‮⁠⁦-⁩﻿]/;
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}"; // 8 unités
const FLAG_FR = "\u{1F1EB}\u{1F1F7}"; // 4 unités
const RI_F = "\u{1F1EB}"; // indicateur régional seul (2 unités)
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemesOf = (s: string) => [...segmenter.segment(s)].map((g) => g.segment);

describe("QA T14k — cleanXiboScreenName, coupure sur un graphème", () => {
  it("nom de 200 unités pile qui finit par un drapeau : gardé tel quel ; une unité de plus avant : drapeau retiré en entier", () => {
    const exact = "x".repeat(196) + FLAG_FR;
    expect(exact.length).toBe(200);
    expect(cleanXiboScreenName(exact)).toBe(exact);
    expect(cleanXiboScreenName("x".repeat(197) + FLAG_FR)).toBe("x".repeat(197));
  });

  it("deux drapeaux collés à la limite : jamais deux moitiés de drapeaux qui en forment un faux", () => {
    // 194 + FR (4) = 198 ; le 2e drapeau (4) dépasse : retiré en entier.
    const raw = "x".repeat(194) + FLAG_FR + "\u{1F1E9}\u{1F1EA}";
    expect(cleanXiboScreenName(raw)).toBe("x".repeat(194) + FLAG_FR);
  });

  it("nombre impair d'indicateurs régionaux : la coupure suit le regroupement par paires", () => {
    const raw = "x".repeat(195) + RI_F.repeat(3); // [FF] (4) puis [F] (2) : 195 + 4 = 199, 199 + 2 = 201
    const cleaned = cleanXiboScreenName(raw);
    expect(cleaned).toBe("x".repeat(195) + RI_F.repeat(2));
    expect(wellFormed(cleaned)).toBe(true);
  });

  it("famille ZWJ qui finit pile à 200, puis suite : famille gardée entière, suite retirée", () => {
    const raw = "x".repeat(192) + FAMILY + " Salle";
    expect(cleanXiboScreenName(raw)).toBe("x".repeat(192) + FAMILY);
  });

  it("famille ZWJ à cheval : jamais un homme seul suivi d'un ZWJ orphelin", () => {
    for (let prefix = 193; prefix <= 199; prefix++) {
      const cleaned = cleanXiboScreenName("x".repeat(prefix) + FAMILY);
      expect(cleaned, String(prefix)).toBe("x".repeat(prefix));
      expect(cleaned.endsWith("‍"), String(prefix)).toBe(false);
    }
  });

  it("caractère combinant juste après la 200e unité : la lettre de base part avec lui (pas de « e » sans son accent)", () => {
    expect(cleanXiboScreenName("x".repeat(199) + "é")).toBe("x".repeat(199));
    expect(cleanXiboScreenName("x".repeat(198) + "é")).toBe("x".repeat(198) + "é");
    // Plusieurs accents empilés : la lettre et tous ses accents restent ensemble.
    expect(cleanXiboScreenName("x".repeat(196) + "á̂̃̄")).toBe("x".repeat(196));
  });

  it("syllabe coréenne en jamos (deux unités BMP, un seul graphème) : pas coupée", () => {
    expect(cleanXiboScreenName("x".repeat(199) + "가")).toBe("x".repeat(199));
    expect(cleanXiboScreenName("x".repeat(198) + "가")).toBe("x".repeat(198) + "가");
  });

  it("chaîne ZWJ plus longue que 200 à elle seule : coupée, bien formée, jamais vide", () => {
    const chain = "\u{1F468}‍".repeat(100) + "\u{1F468}"; // un seul graphème de 302 unités
    expect(graphemesOf(chain)).toHaveLength(1);
    const cleaned = cleanXiboScreenName(chain);
    expect(cleaned.length).toBeGreaterThan(0);
    expect(cleaned.length).toBeLessThanOrEqual(200);
    expect(wellFormed(cleaned)).toBe(true);
    expect(chain.startsWith(cleaned)).toBe(true);
    // Variante où la 200e unité est la 1re moitié d'un emoji : elle ne doit pas rester seule.
    const shifted = "\u{1F468}️" + "‍\u{1F468}".repeat(100); // 3 + 300 unités, un seul graphème
    expect(graphemesOf(shifted)).toHaveLength(1);
    expect(shifted.charCodeAt(199)).toBeGreaterThanOrEqual(0xd800);
    expect(shifted.charCodeAt(199)).toBeLessThanOrEqual(0xdbff);
    const cut = cleanXiboScreenName(shifted);
    expect(wellFormed(cut)).toBe(true);
    expect(cut).toBe(shifted.slice(0, 199));
  });

  it("emoji drapeau/famille séparés par des invisibles retirés : l'emoji se recompose et compte pour sa vraie longueur", () => {
    // U+200B entre deux indicateurs régionaux : retiré, le drapeau se reforme.
    expect(cleanXiboScreenName(`Terrasse \u{1F1EB}​\u{1F1F7}`)).toBe(`Terrasse ${FLAG_FR}`);
    // U+FEFF au milieu d'une famille : retiré, ZWJ gardés.
    expect(cleanXiboScreenName(`Salle \u{1F468}﻿‍\u{1F469}`)).toBe("Salle \u{1F468}‍\u{1F469}");
  });

  it("U+200C / U+200D gardés même en bout de nom (pas de trim qui les mange), U+2060 retiré", () => {
    expect(cleanXiboScreenName("Salle‌")).toBe("Salle‌");
    expect(cleanXiboScreenName("⁠Salle⁠ ⁠")).toBe("Salle");
  });

  it("noms faits seulement d'invisibles et d'espaces, mélangés : vide (repli)", () => {
    expect(cleanXiboScreenName("​ ﻿⁠؜\t​")).toBe("");
    expect(cleanXiboScreenName("﻿".repeat(1000))).toBe("");
  });

  it("espace insécable / espace fine avant la coupure : pas d'espace finale", () => {
    expect(cleanXiboScreenName("x".repeat(199) + " \u{1F950}")).toBe("x".repeat(199));
    expect(cleanXiboScreenName("x".repeat(198) + " ​\u{1F950}")).toBe("x".repeat(198));
  });

  it("propriétés générales sur 2 000 noms générés : bien formé, ≤ 200, sans invisible, sans espace en bord, préfixe du nom nettoyé, idempotent", () => {
    const pieces = [
      "a", "é", "é", " ", "  ", " ", "\t", "\u0000", "​", "﻿", "⁠", "؜", "‎",
      "‮", "‌", "‍", "\u{1F950}", FAMILY, FLAG_FR, RI_F, "\u{1F44D}\u{1F3FD}", "☕️", "가",
      "שלום", "مرحبا", "スクリーン", "x".repeat(37),
    ];
    // Générateur pseudo-aléatoire déterministe (reproductible).
    let seed = 0x7e5e;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let n = 0; n < 2000; n++) {
      const count = 1 + (next() % 60);
      let raw = "";
      for (let i = 0; i < count; i++) raw += pieces[next() % pieces.length];
      const cleaned = cleanXiboScreenName(raw);
      const label = JSON.stringify(raw);
      expect(wellFormed(cleaned), label).toBe(true);
      expect(cleaned.length, label).toBeLessThanOrEqual(200);
      expect(cleaned, label).not.toMatch(FORBIDDEN);
      expect(cleaned, label).toBe(cleaned.trim());
      expect(cleanXiboScreenName(cleaned), label).toBe(cleaned);
      // Toujours un préfixe du nom nettoyé non coupé, coupé entre deux graphèmes.
      const untruncated = raw
        .replace(/[؜​‎‏‪-‮⁠⁦-⁩﻿]/g, "")
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      expect(untruncated.startsWith(cleaned), label).toBe(true);
      if (untruncated.length <= 200) {
        expect(cleaned, label).toBe(untruncated);
      } else {
        const segments = [...segmenter.segment(untruncated)];
        const boundaries = new Set(segments.map((g) => g.index + g.segment.length));
        // Premier graphème plus long que 200 (cas particulier documenté) : coupe sur un point de code.
        if (segments[0]!.segment.length <= 200) {
          // Oracle : la dernière frontière de graphème ≤ 200 (graphèmes entiers, le plus loin possible).
          const end = Math.max(...[...boundaries].filter((e) => e <= 200));
          expect(cleaned, label).toBe(untruncated.slice(0, end).trim());
        }
      }
    }
  });
});

describe("QA T14k — synchro contre le Xibo simulé : noms piégés", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const addDisplay = (displayId: number, name: string) => {
    const model = b.mock.state.displays.get(1)!;
    b.mock.state.displays.set(displayId, { ...model, displayId, display: name });
  };

  it("nouvel écran nommé seulement d'U+200B / U+FEFF / U+2060 : nom de repli ; nom long à emojis : coupé proprement en base", async () => {
    addDisplay(60, "​﻿⁠​");
    addDisplay(61, "﻿" + "x".repeat(199) + "\u{1F950}Fin");
    addDisplay(62, "؜Vitrine​ " + FAMILY);
    const result = await syncScreens(b.deps);
    expect(result).toMatchObject({ ok: true });
    const rows = new Map((await b.handle.db.select().from(screens)).map((r) => [r.xiboDisplayId, r.name]));
    expect(rows.get(60)).toBe("Écran Xibo 60");
    // Relu depuis PostgreSQL : pas de « � » (moitié d'emoji) en fin de nom.
    expect(rows.get(61)).toBe("x".repeat(199));
    expect(rows.get(62)).toBe(`Vitrine ${FAMILY}`);
    for (const name of rows.values()) {
      expect(name).not.toMatch(FORBIDDEN);
      expect(name).not.toContain("�");
    }
  });
});
