// QA T14v : cas limites de la recherche de la médiathèque (forme NFC,
// séparateurs U+2028/U+2029, espaces Zs) — `cleanSearch` et `searchableText`
// (src/server/auth/repositories/media.ts), via la garde `media.list`.
// Noms enregistrés par renommage (`media.update`), identiques chez A et B :
// une fuite entre clients se verrait tout de suite. Chaque recherche est faite
// par A, par B et par l'admin dans l'espace de A.
// Invisibles, accents combinants et jamos hangûl écrits en échappements.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccessContext } from "./context";
import { cleanSearch, MAX_SEARCH_LENGTH, searchableText } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const AIGU = "\u0301";
const GRAVE = "\u0300";
const CIRC = "\u0302";
const ZWJ = "\u200d";
const NBSP = "\u00a0";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;
/** Syllabe U+AC01 en jamos séparés (forme NFD : 3 points de code). */
const GAK_NFD = "\u1100\u1161\u11a8";
const GAK = "\uac01";
/** « Hangeul » (U+D55C U+AE00) en jamos séparés (NFD) et en syllabes (NFC). */
const HANGEUL_NFD = "\u1112\u1161\u11ab\u1100\u1173\u11af";
const HANGEUL = "\ud55c\uae00";

const LONG_BASE = "Promotion speciale ".repeat(5).slice(0, 80); // 80 caractères ASCII

const NOMS = {
  /** Nom de Mac (NFD) avec insécable et emoji composé. */
  melange: `Cafe${AIGU}${NBSP}${FAMILLE} cre${GRAVE}me.png`,
  /** Jokers LIKE et barre oblique inverse, accents décomposés. */
  jokers: `Remise 50% e${AIGU}te${AIGU}_2\\a${GRAVE}.png`,
  /** Ressemble à `jokers` si `%` ou `_` servaient de jokers. */
  leurre: `Remise 50x e${AIGU}te${AIGU}Z2\\a${GRAVE}.png`,
  /** Hangûl en jamos (NFD) : la forme NFC est trois fois plus courte. */
  hangeul: `${HANGEUL_NFD} menu.png`,
  /** Hangûl en syllabes (NFC). */
  hangeulNfc: `Carte ${GAK} ${HANGEUL}.png`,
  /** Nom long, accent décomposé juste autour de la 100e position. */
  long: `${LONG_BASE}${"e".repeat(18)}e${AIGU}xyz fin.png`,
  /** Lettre sans forme composée possible (« q » + accent) : reste en deux points de code. */
  sansComposition: `Bar q${AIGU}uartier.png`,
  /** Plusieurs accents empilés, ordre canonique différent de la saisie. */
  empiles: `Pho\u031b${AIGU}\u0323 bo.png`,
} as const;
type Cle = keyof typeof NOMS;

let f: Fixture;
const idsA = {} as Record<Cle, string>;
const idsB = {} as Record<Cle, string>;
let tousA: string[];

beforeAll(async () => {
  f = await createFixture();
  for (const [cle, name] of Object.entries(NOMS) as [Cle, string][]) {
    for (const [ctx, ids] of [
      [f.ctx.a, idsA],
      [f.ctx.b, idsB],
    ] as const) {
      const created = await f.data.media.create(ctx, { name: "x.png", type: "image", sizeBytes: 1, mimeType: "image/png" });
      const renamed = await f.data.media.update(ctx, created.id, { name });
      expect(renamed.name).toBe(name);
      ids[cle] = created.id;
    }
  }
  tousA = (await f.data.media.list(f.ctx.a, {})).map((m) => m.id).sort();
});
afterAll(async () => {
  await f?.handle.close();
});

async function cherche(ctx: AccessContext, search: string): Promise<string[]> {
  return (await f.data.media.list(ctx, { search })).map((m) => m.id).sort();
}

/** A, B et l'admin dans l'espace de A : chacun ne voit que les siens, exactement `cles`. */
async function trouveSeulement(search: string, ...cles: Cle[]): Promise<void> {
  const deA = cles.map((c) => idsA[c]).sort();
  const deB = cles.map((c) => idsB[c]).sort();
  expect(await cherche(f.ctx.a, search), JSON.stringify(search)).toEqual(deA);
  expect(await cherche(f.ctx.b, search), JSON.stringify(search)).toEqual(deB);
  expect(await cherche(f.ctx.adminAsA, search), JSON.stringify(search)).toEqual(deA);
}

describe("QA T14v — formes mélangées (NFD + insécable + emoji composé)", () => {
  it("recherche composée, espace ordinaire, emoji avec ses liants : retrouve le nom de Mac", async () => {
    await trouveSeulement(`Café ${FAMILLE} crème`, "melange");
  });

  it("emoji sans ses liants (copié par un outil qui les perd) : retrouve aussi", async () => {
    await trouveSeulement(`Café \u{1F468}\u{1F469}\u{1F467} crème`, "melange");
  });

  it("recherche en majuscules accentuées décomposées : retrouve (majuscules ignorées après NFC)", async () => {
    await trouveSeulement(`CAFE${AIGU}${NBSP}${FAMILLE}`, "melange");
  });

  it("le nom collé tel quel, en NFC ou en NFD, retrouve toujours le nom", async () => {
    for (const forme of [NOMS.melange, NOMS.melange.normalize("NFC"), NOMS.melange.normalize("NFD")]) {
      await trouveSeulement(forme, "melange");
    }
  });
});

describe("QA T14v — jokers `%`, `_`, `\\` combinés à des accents décomposés", () => {
  it("`%` et `_` restent des caractères ordinaires, accents en NFD ou NFC", async () => {
    await trouveSeulement("50% été_2\\à", "jokers");
    await trouveSeulement(`50% e${AIGU}te${AIGU}_2\\a${GRAVE}`, "jokers");
    await trouveSeulement("été_", "jokers");
    await trouveSeulement("_2\\à", "jokers");
    await trouveSeulement("2\\à", "jokers", "leurre");
  });

  it("le leurre n'est jamais trouvé par une recherche avec `%` ou `_`", async () => {
    await trouveSeulement("50% é", "jokers");
    await trouveSeulement("té_", "jokers");
    await trouveSeulement("50x étéZ2", "leurre");
  });

  it("accent combinant collé à un joker ou à la barre oblique : pas d'erreur, pas de « tout »", async () => {
    for (const search of [`%${AIGU}`, `_${AIGU}`, `\\${AIGU}`, `${AIGU}%`, `%${AIGU}_${GRAVE}\\`]) {
      const ids = await cherche(f.ctx.a, search);
      expect(ids, JSON.stringify(search)).not.toEqual(tousA);
      expect(ids, JSON.stringify(search)).not.toContain(idsA.melange);
    }
  });
});

describe("QA T14v — recherche faite seulement d'espaces exotiques ou d'invisibles", () => {
  const VIDES = [
    "\u3000",
    "\u2003\u2009\u202f\u00a0",
    "\u200b\u200c\u200d\ufeff",
    "\u2028\u2029",
    "\u180e\u2060\u2061\u2062\u2063\u2064",
    "\u00ad",
    "\u202e\u202d\u2066\u2069",
    "\u{E0001}\u{E0067}\u{E007F}",
    "\u3000\u200b\u2028 \u00a0\u2029\t\n",
  ];

  it.each(VIDES.map((v) => [JSON.stringify(v), v]))("%s : nettoyée en recherche vide", (_l, search) => {
    expect(cleanSearch(search)).toBe("");
  });

  it("se comporte comme une recherche vide (tous les médias du client), sans erreur", async () => {
    for (const search of VIDES) {
      expect(await cherche(f.ctx.a, search), JSON.stringify(search)).toEqual(tousA);
      expect(await cherche(f.ctx.adminAsA, search), JSON.stringify(search)).toEqual(tousA);
      const deB = await cherche(f.ctx.b, search);
      for (const id of tousA) expect(deB).not.toContain(id);
    }
  });
});

describe("QA T14v — hangûl : la forme NFC change la longueur", () => {
  it("nom en jamos (NFD) : retrouvé par les syllabes (NFC) et par les jamos", async () => {
    // HANGEUL est aussi dans le nom `hangeulNfc`.
    await trouveSeulement(HANGEUL, "hangeul", "hangeulNfc");
    await trouveSeulement(HANGEUL_NFD, "hangeul", "hangeulNfc");
    await trouveSeulement(`${HANGEUL} menu`, "hangeul");
  });

  it("nom en syllabes (NFC) : retrouvé par les jamos collés (NFD)", async () => {
    await trouveSeulement(GAK_NFD, "hangeulNfc");
    await trouveSeulement(`${GAK_NFD} ${HANGEUL_NFD}`, "hangeulNfc");
  });

  it("recherche de 100 syllabes en jamos (300 points de code) : gardée entière après NFC", () => {
    const cleaned = cleanSearch(GAK_NFD.repeat(MAX_SEARCH_LENGTH));
    expect(cleaned).toBe(GAK.repeat(MAX_SEARCH_LENGTH));
  });

  it("coupe à la longueur max d'une recherche en jamos : jamais une syllabe tronquée", () => {
    // 99 caractères puis une syllabe en jamos : la coupe se fait après la NFC,
    // donc U+AC01 entier en 100e position, et pas U+AC00 (jamo de fin perdu).
    const cleaned = cleanSearch(`${"x".repeat(99)}${GAK_NFD}zzz`);
    expect(Array.from(cleaned)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(cleaned.endsWith(GAK)).toBe(true);
  });
});

describe("QA T14v — coupe à la longueur maximale et accents décomposés", () => {
  it("la 100e lettre accentuée en NFD garde son accent après la coupe", () => {
    const cleaned = cleanSearch(`${"a".repeat(99)}e${AIGU}bcd`);
    expect(Array.from(cleaned)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(cleaned.at(-1)).toBe("é");
  });

  it("nom long avec accent décomposé vers la 100e position : retrouvé par lui-même collé (NFD ou NFC)", async () => {
    // LONG_BASE (80) + 18 « e » + « é » = 99e caractère, puis « xyz fin.png ».
    await trouveSeulement(NOMS.long, "long");
    await trouveSeulement(NOMS.long.normalize("NFC"), "long");
    // Même nom précédé d'espaces exotiques et d'invisibles, qui ne comptent pas dans la longueur.
    await trouveSeulement(`\u3000\u200b\u2028${NBSP}${NOMS.long}`, "long");
  });

  it("recherche décomposée plus longue que la limite (avant NFC) : coupée sans erreur et retrouve le nom", async () => {
    const recherche = `${LONG_BASE}${"e".repeat(18)}e${AIGU}xyz fin.png`.replace(/e/g, `e${AIGU}`);
    expect(Array.from(recherche).length).toBeGreaterThan(MAX_SEARCH_LENGTH + 20);
    // Le nom correspondant, tout en « é » composés.
    const created = await f.data.media.create(f.ctx.a, { name: "x.png", type: "image", sizeBytes: 1, mimeType: "image/png" });
    await f.data.media.update(f.ctx.a, created.id, { name: recherche.normalize("NFC") });
    try {
      expect(await cherche(f.ctx.a, recherche)).toEqual([created.id]);
      expect(await cherche(f.ctx.adminAsA, recherche)).toEqual([created.id]);
      expect(await cherche(f.ctx.b, recherche)).toEqual([]);
    } finally {
      await f.data.media.update(f.ctx.a, created.id, { name: "retire du test.png" });
    }
  });
});

describe("QA T14v — accents sans forme composée ou empilés", () => {
  it("« q » + accent (pas de forme composée) : retrouvé, et « q » seul aussi", async () => {
    await trouveSeulement(`q${AIGU}uartier`, "sansComposition");
    await trouveSeulement("Bar q", "sansComposition");
  });

  it("accents empilés dans un autre ordre que le nom : ordre canonique des deux côtés", async () => {
    // Nom : o + corne (U+031B) + aigu + point souscrit. Recherche : o + point souscrit + corne + aigu.
    await trouveSeulement(`Pho\u0323\u031b${AIGU}`, "empiles");
    // U+1EE3 précomposé = o + corne + point souscrit ; l'aigu reste à part en NFC.
    await trouveSeulement("Ph\u1ee3", "empiles");
    await trouveSeulement(`Ph\u1ee3${AIGU} bo`, "empiles");
  });
});

describe("QA T14v — propriété : un nom tiré au hasard, collé dans la recherche, se retrouve", () => {
  // Graine fixe : rejouable. Alphabet volontairement piégé.
  const ALPHABET = [
    "a", "e", "o", "u", "A", "E", "q", "1", "%", "_", "\\", ".", "-", " ",
    AIGU, GRAVE, CIRC, "\u0323", "\u031b", "\u0308",
    "é", "É", "è", "ê", "ü",
    NBSP, "\u202f", "\u2003", "\u2009", "\u3000", "\u1680", "\u2000", "\u2001",
    "\u200b", ZWJ, "\u200c", "\ufeff", "\u2060", "\u00ad", "\u202e",
    "\u2028", "\u2029",
    "\u1100", "\u1161", "\u11a8", GAK,
    "\u{1F468}", "\u{1F3FD}", "\u{1F3F4}", "\u{E0067}",
  ];
  let graine = 14_022;
  const hasard = (n: number) => {
    graine = (graine * 1_103_515_245 + 12_345) % 2_147_483_648;
    return graine % n;
  };
  const noms = Array.from({ length: 40 }, (_v, i) => {
    let nom = `P${i}x`;
    const longueur = 3 + hasard(40);
    for (let k = 0; k < longueur; k += 1) nom += ALPHABET[hasard(ALPHABET.length)];
    return `${nom}.png`;
  });

  it("collé tel quel, en NFC ou en NFD : retrouvé chez A, jamais chez B, et l'admin dans A le voit", async () => {
    const ids: string[] = [];
    for (const nom of noms) {
      const created = await f.data.media.create(f.ctx.a, { name: "x.png", type: "image", sizeBytes: 1, mimeType: "image/png" });
      await f.data.media.update(f.ctx.a, created.id, { name: nom });
      ids.push(created.id);
    }
    try {
      for (const [i, nom] of noms.entries()) {
        for (const forme of [nom, nom.normalize("NFC"), nom.normalize("NFD")]) {
          const label = JSON.stringify(forme);
          expect(await cherche(f.ctx.a, forme), label).toContain(ids[i]);
          expect(await cherche(f.ctx.adminAsA, forme), label).toContain(ids[i]);
          expect(await cherche(f.ctx.b, forme), label).not.toContain(ids[i]);
        }
      }
    } finally {
      for (const id of ids) await f.data.media.update(f.ctx.a, id, { name: "retire du test.png" });
    }
  });

  it("même forme en SQL (`searchableText`) et en JavaScript (`cleanSearch`) pour chaque nom", async () => {
    for (const nom of noms) {
      const result = (await f.handle.db.execute(sql`select ${searchableText(sql`${nom}::text`)} as v`)) as unknown as
        | { rows: { v: string }[] }
        | { v: string }[];
      const rows = Array.isArray(result) ? result : result.rows;
      const enBase = rows[0]!.v.trim();
      const attendu = cleanSearch(nom);
      if (Array.from(enBase).length <= MAX_SEARCH_LENGTH) expect(enBase, JSON.stringify(nom)).toBe(attendu);
      else expect(enBase.startsWith(attendu), JSON.stringify(nom)).toBe(true);
    }
  });
});
