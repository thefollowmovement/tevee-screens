// T14v : la recherche de la médiathèque et le nom d'un média sont comparés
// sous la même forme (`cleanSearch` côté recherche, `searchableText` en SQL,
// src/server/auth/repositories/media.ts) :
// - forme composée NFC des deux côtés (nom de fichier de Mac en forme
//   décomposée, nom renommé en NFD) ;
// - séparateurs de ligne U+2028/U+2029 retirés des deux côtés ;
// - toutes les espaces de la catégorie Zs (cadratin, fine, idéographique…)
//   lues comme une espace ordinaire, suites ramenées à une seule.
// Noms saisis par renommage (`media.update`, règle de validation inchangée),
// identiques chez les clients A et B : une fuite se verrait tout de suite.
// `normalize`, `translate` et `regexp_replace` sont vérifiés sur PGlite et,
// si `TEST_POSTGRES_URL` est donné, sur un vrai PostgreSQL.
// Caractères invisibles et accents combinants écrits en échappements.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import type { AccessContext } from "./context";
import { cleanSearch, MAX_SEARCH_LENGTH, nameSearchCharacters, searchableText } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const AIGU = "\u0301";
const GRAVE = "\u0300";
const NOMS = {
  /** « Café crème » en forme décomposée (Mac). */
  decompose: `Cafe${AIGU} cre${GRAVE}me.png`,
  /** « Thé glacé » en forme composée. */
  compose: "Th\u00e9 glac\u00e9.png",
  ligne: "Menu\u2028minuit.png",
  paragraphe: "Carte\u2029vins.png",
  cadratin: "Menu\u2003midi.png",
  fine: "Plat\u2009du\u3000jour.png",
  suite: "Happy\u2003\u2009 \u3000hour.png",
  invisible: "Go\u200bu\u0302ter.png",
} as const;
type Cle = keyof typeof NOMS;

let f: Fixture;
const idsA = {} as Record<Cle, string>;
const idsB = {} as Record<Cle, string>;

beforeAll(async () => {
  f = await createFixture();
  for (const [cle, name] of Object.entries(NOMS) as [Cle, string][]) {
    for (const [ctx, ids] of [
      [f.ctx.a, idsA],
      [f.ctx.b, idsB],
    ] as const) {
      const created = await f.data.media.create(ctx, { name: "x.png", type: "image", sizeBytes: 1, mimeType: "image/png" });
      // Renommage : le nom est enregistré tel quel (forme décomposée comprise).
      const renamed = await f.data.media.update(ctx, created.id, { name });
      expect(renamed.name).toBe(name);
      ids[cle] = created.id;
    }
  }
});
afterAll(async () => {
  await f?.handle.close();
});

async function cherche(ctx: AccessContext, search: string): Promise<string[]> {
  return (await f.data.media.list(ctx, { search })).map((m) => m.id).sort();
}

/** Recherche faite par A, B et l'admin dans l'espace de A : chacun ne voit que les siens. */
async function trouveSeulement(search: string, ...cles: Cle[]): Promise<void> {
  const deA = cles.map((c) => idsA[c]).sort();
  const deB = cles.map((c) => idsB[c]).sort();
  expect(await cherche(f.ctx.a, search), JSON.stringify(search)).toEqual(deA);
  expect(await cherche(f.ctx.b, search), JSON.stringify(search)).toEqual(deB);
  expect(await cherche(f.ctx.adminAsA, search), JSON.stringify(search)).toEqual(deA);
}

describe("T14v — cleanSearch", () => {
  it("met la recherche en forme composée NFC", () => {
    expect(cleanSearch(`Cafe${AIGU}`)).toBe("Caf\u00e9");
    expect(cleanSearch(`Cafe${AIGU}`)).toHaveLength(4);
    expect(cleanSearch("Caf\u00e9")).toBe("Caf\u00e9");
  });

  it("compose aussi une lettre et son accent séparés par un invisible retiré", () => {
    expect(cleanSearch(`Cafe\u200b${AIGU}`)).toBe("Caf\u00e9");
  });

  it("retire les séparateurs U+2028 et U+2029 (comme le nom gardé d'un fichier), sans les lire comme une espace", () => {
    expect(cleanSearch("Menu\u2028minuit")).toBe("Menuminuit");
    expect(cleanSearch("Carte\u2029vins")).toBe("Cartevins");
    expect(cleanSearch("\u2028\u2029")).toBe("");
  });

  it("lit toute espace de la catégorie Zs comme une espace ordinaire, suites regroupées", () => {
    const { spaces } = nameSearchCharacters();
    for (const espace of spaces) expect(cleanSearch(`a${espace}b`), espace.codePointAt(0)!.toString(16)).toBe("a b");
    expect(cleanSearch(`a${spaces}b`)).toBe("a b");
  });

  it("la longueur maximale est comptée après la mise en forme NFC", () => {
    const cleaned = cleanSearch(`e${AIGU}`.repeat(MAX_SEARCH_LENGTH + 10));
    expect(Array.from(cleaned)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(cleaned).toBe("\u00e9".repeat(MAX_SEARCH_LENGTH));
  });
});

describe("T14v — caractères remplacés dans le nom (SQL)", () => {
  it("espaces : toute la catégorie Zs sauf l'espace ordinaire ; retirés : Cf, U+2028, U+2029", () => {
    const { spaces, removed } = nameSearchCharacters();
    for (const c of ["\u00a0", "\u202f", "\u2003", "\u2009", "\u3000", "\u1680", "\u205f"]) expect(spaces).toContain(c);
    expect(spaces).not.toContain(" ");
    for (const c of ["\u200c", "\u200d", "\u200b", "\ufeff", "\u202e", "\u2028", "\u2029", "\u{E0067}"]) {
      expect(removed).toContain(c);
    }
    for (const c of Array.from(spaces)) expect(/\p{Zs}/u.test(c)).toBe(true);
    for (const c of Array.from(removed)) expect(/[\p{Cf}\p{Zl}\p{Zp}]/u.test(c)).toBe(true);
  });
});

describe("T14v — recherche via la garde (PGlite) : nom et recherche sous la même forme", () => {
  it("nom renommé en forme décomposée : retrouvé par la recherche tapée en forme composée", async () => {
    await trouveSeulement("Caf\u00e9 cr\u00e8me", "decompose");
    // Majuscules ignorées aussi (« Promo café » du jeu de test est aussi trouvé par « café » seul).
    await trouveSeulement("caf\u00e9 CR\u00c8ME", "decompose");
  });

  it("nom en forme composée : retrouvé par la recherche collée en forme décomposée", async () => {
    await trouveSeulement(`The${AIGU} glace${AIGU}`, "compose");
  });

  it("le nom décomposé collé tel quel retrouve aussi le nom", async () => {
    await trouveSeulement(NOMS.decompose, "decompose");
  });

  it("accent séparé de sa lettre par un invisible dans le nom : retrouvé par « û » tapé au clavier", async () => {
    await trouveSeulement("Go\u00fbter", "invisible");
  });

  it("séparateur de ligne ou de paragraphe dans un nom renommé : retiré des deux côtés", async () => {
    await trouveSeulement("Menuminuit", "ligne");
    await trouveSeulement(NOMS.ligne, "ligne");
    await trouveSeulement("Cartevins", "paragraphe");
    await trouveSeulement(NOMS.paragraphe, "paragraphe");
    await trouveSeulement("Menu minuit");
  });

  it("espaces Zs d'un nom renommé : lues comme une espace ordinaire", async () => {
    await trouveSeulement("Menu midi", "cadratin");
    await trouveSeulement("Plat du jour", "fine");
    await trouveSeulement(NOMS.fine, "fine");
    await trouveSeulement("Menu\u3000midi", "cadratin");
  });

  it("suite d'espaces différentes dans un nom renommé : ramenée à une seule", async () => {
    await trouveSeulement("Happy hour", "suite");
    await trouveSeulement(NOMS.suite, "suite");
  });

  it("recherche bizarre (NUL, moitié d'emoji, séparateurs, accent seul) : jamais d'erreur de la base", async () => {
    for (const search of ["\u0000", "\ud83d", "\u2028\u2029", AIGU, `${AIGU}%_\\`, "\u0000Caf\ud800e\u0301"]) {
      await expect(f.data.media.list(f.ctx.a, { search })).resolves.toBeInstanceOf(Array);
    }
  });

  it("admin global : voit les médias des deux clients ; client B ne voit jamais ceux de A", async () => {
    const tous = await cherche(f.ctx.admin, "Caf\u00e9 cr\u00e8me");
    expect(tous).toEqual([idsA.decompose, idsB.decompose].sort());
    const deB = await cherche(f.ctx.b, "Caf\u00e9");
    expect(deB).not.toContain(idsA.decompose);
  });
});

/** Valeurs vérifiées sur chaque moteur : (texte brut, forme attendue). */
const CAS_SQL: [string, string][] = [
  [`Cafe${AIGU}`, "Caf\u00e9"],
  ["Menu\u2028minuit", "Menuminuit"],
  ["a\u2003\u2009 \u3000b", "a b"],
  [`x\u200d\u{E0067}y\u00a0z\u202fw`, "xy z w"],
  [`Cafe\u200b${AIGU}`, "Caf\u00e9"],
];

async function forme(handle: DatabaseHandle, text: string): Promise<string> {
  const result = (await handle.db.execute(sql`select ${searchableText(sql`${text}::text`)} as v`)) as unknown as
    | { rows: { v: string }[] }
    | { v: string }[];
  const rows = Array.isArray(result) ? result : result.rows;
  return rows[0]!.v;
}

describe("T14v — normalize/translate/regexp_replace : même résultat en PGlite et en PostgreSQL", () => {
  const cibles: [string, string | undefined][] = [
    ["PGlite", ""],
    ["PostgreSQL (TEST_POSTGRES_URL)", process.env.TEST_POSTGRES_URL],
  ];
  for (const [nom, url] of cibles) {
    describe.skipIf(url === undefined)(nom, () => {
      let handle: DatabaseHandle;
      beforeAll(() => {
        handle = createDatabase(url);
      });
      afterAll(async () => {
        await handle?.close();
      });
      it.each(CAS_SQL)("%j → %j, comme cleanSearch", async (brut, attendu) => {
        expect(await forme(handle, brut)).toBe(attendu);
        expect(cleanSearch(brut)).toBe(attendu);
      });
    });
  }
});
