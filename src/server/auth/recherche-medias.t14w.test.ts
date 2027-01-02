// T14w : caractères de contrôle d'un ancien nom (enregistré avant T14t, qui
// les refuse désormais à l'écriture), règle asymétrique
// (src/server/auth/repositories/media.ts) :
// - nom (`searchableText`) : contrôles qui sont des blancs (tabulation, saut
//   de ligne, tabulation verticale, saut de page, retour chariot, U+0085) →
//   une espace, regroupée avec les autres ; autres contrôles Cc retirés ;
// - recherche (`cleanSearch`, inchangée depuis T14v) : tous les contrôles
//   retirés, comme dans le nom gardé à l'envoi d'un fichier.
// Les noms sont insérés directement en base (la garde refuserait ces
// caractères), identiques chez les clients A et B : une fuite se verrait.
// Coupe de la recherche longue : après la forme NFC, sans perdre un nom.
// Caractères de contrôle et accents combinants écrits en échappements.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { media } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { cleanSearch, MAX_SEARCH_LENGTH, nameSearchCharacters, searchableText } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const NOMS = {
  tabulation: "Plat\tdu jour.png",
  ligne: "Menu\ndu soir.png",
  retour: "Happy\r\nhour.png",
  divers: "Brunch\u000b\u000c\u0085dimanche.png",
  autre: "Pro\u0001mo\u007f d'\u009fhiver.png",
  ordinaire: "Plat du jour (copie).png",
} as const;
type Cle = keyof typeof NOMS;

let f: Fixture;
const idsA = {} as Record<Cle, string>;
const idsB = {} as Record<Cle, string>;

beforeAll(async () => {
  f = await createFixture();
  for (const [cle, name] of Object.entries(NOMS) as [Cle, string][]) {
    for (const [clientId, ids] of [
      [f.ids.A, idsA],
      [f.ids.B, idsB],
    ] as const) {
      // Insertion directe : ancien nom d'avant T14t, jamais réécrit.
      const [row] = await f.handle.db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1, mimeType: "image/png" })
        .returning();
      expect(row!.name).toBe(name);
      ids[cle] = row!.id;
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

describe("T14w — cleanSearch : tous les contrôles retirés (comme T14v) ; listes du nom", () => {
  it("tabulation, saut de ligne, retour chariot, tabulation verticale, saut de page, U+0085 : retirés de la recherche", () => {
    for (const blanc of ["\t", "\n", "\r", "\u000b", "\u000c", "\u0085", "\r\n"]) {
      expect(cleanSearch(`Plat${blanc}du jour`), JSON.stringify(blanc)).toBe("Platdu jour");
    }
    // Une vraie espace à côté reste une espace.
    expect(cleanSearch("Plat\t \u00a0\ndu jour")).toBe("Plat du jour");
  });

  it("autres contrôles (NUL, U+0001, U+001F, DEL, C1 hors U+0085) : retirés, sans espace", () => {
    for (const autre of ["\u0000", "\u0001", "\u001c", "\u001f", "\u007f", "\u0080", "\u009f"]) {
      expect(cleanSearch(`Pro${autre}mo`), JSON.stringify(autre)).toBe("Promo");
    }
  });

  it("les contrôles blancs sont exactement les Cc que `\\s` ou Unicode (White_Space) lisent comme des blancs", () => {
    const attendus: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const c = String.fromCodePoint(code);
      if (/\p{Cc}/u.test(c) && (/\s/u.test(c) || /\p{White_Space}/u.test(c))) attendus.push(c);
    }
    expect(Array.from(nameSearchCharacters().blankControls)).toEqual(attendus);
    expect(attendus.join("")).toBe("\t\n\u000b\u000c\r\u0085");
  });

  it("côté nom : autres contrôles = tous les Cc sauf les blancs et le caractère nul (refusé par PostgreSQL)", () => {
    const { controls, blankControls, spaces, removed } = nameSearchCharacters();
    for (const c of Array.from(controls)) expect(/\p{Cc}/u.test(c)).toBe(true);
    expect(controls).not.toContain("\u0000");
    for (const c of Array.from(blankControls)) expect(controls).not.toContain(c);
    // 65 contrôles Cc en tout : 6 blancs, le caractère nul, 58 autres.
    expect(Array.from(controls)).toHaveLength(65 - 6 - 1);
    // Les listes de T14v sont inchangées (pas de contrôle dedans).
    for (const c of Array.from(spaces + removed)) expect(/\p{Cc}/u.test(c)).toBe(false);
  });
});

describe("T14w — ancien nom avec des caractères de contrôle (garde, PGlite)", () => {
  it("« Plat⇥du jour » retrouvé par « Plat du jour » tapé au clavier, jamais chez l'autre client", async () => {
    await trouveSeulement("Plat du jour", "tabulation", "ordinaire");
    await trouveSeulement("plat du JOUR.png", "tabulation");
  });

  // Limite connue, voir docs/decisions.md (T14w) : la recherche retire tous
  // les contrôles (comme le nom gardé à l'envoi d'un fichier), le nom lit
  // les contrôles blancs comme une espace. Coller dans la recherche un ancien
  // nom qui contenait une tabulation donne « Platdu jour » : non retrouvé.
  it("limite connue : la recherche collée « Plat⇥du jour » (lue « Platdu jour ») ne retrouve pas l'ancien nom", async () => {
    expect(cleanSearch("Plat\tdu jour")).toBe("Platdu jour");
    await trouveSeulement("Plat\tdu jour");
    await trouveSeulement(NOMS.tabulation);
  });

  it("saut de ligne, retour chariot + saut de ligne : lus comme une seule espace", async () => {
    await trouveSeulement("Menu du soir", "ligne");
    await trouveSeulement("Happy hour", "retour");
    await trouveSeulement("Menudu");
  });

  it("tabulation verticale, saut de page et U+0085 à la suite : une seule espace", async () => {
    await trouveSeulement("Brunch dimanche", "divers");
  });

  it("autres contrôles (U+0001, DEL, U+009F) : retirés du nom, pas lus comme une espace", async () => {
    await trouveSeulement("Promo d'hiver", "autre");
    await trouveSeulement(NOMS.autre, "autre");
    await trouveSeulement("Pro mo");
  });

  it("admin global : voit les deux clients ; client B ne voit jamais ceux de A", async () => {
    expect(await cherche(f.ctx.admin, "Plat du jour.png")).toEqual([idsA.tabulation, idsB.tabulation].sort());
    const deB = await cherche(f.ctx.b, "Plat du jour");
    for (const id of Object.values(idsA)) expect(deB).not.toContain(id);
  });

  it("même forme en SQL (`searchableText`) et en JavaScript (`cleanSearch`), contrôles blancs du nom lus comme une espace", async () => {
    const { blankControls } = nameSearchCharacters();
    for (const nom of [...Object.values(NOMS), "a\t\u2003\n\u00a0b", "\u0001\t\u0085x\u200b\u2028y\u007f"]) {
      const result = (await f.handle.db.execute(sql`select ${searchableText(sql`${nom}::text`)} as v`)) as unknown as
        | { rows: { v: string }[] }
        | { v: string }[];
      const rows = Array.isArray(result) ? result : result.rows;
      // Seul écart (règle asymétrique T14w) : dans le nom, un contrôle blanc vaut une espace.
      // Liste des contrôles blancs lue à la source unique (`nameSearchCharacters`).
      const attendu = cleanSearch(Array.from(nom, (c) => (blankControls.includes(c) ? " " : c)).join(""));
      expect(rows[0]!.v.trim(), JSON.stringify(nom)).toBe(attendu);
    }
  });
});

describe("T14w — coupe d'une recherche longue : après NFC, aucun nom perdu", () => {
  it("syllabes coréennes collées en jamos : comptées une fois recomposées", () => {
    const syllabes = "각".repeat(MAX_SEARCH_LENGTH + 5);
    expect(cleanSearch(syllabes.normalize("NFD"))).toBe("각".repeat(MAX_SEARCH_LENGTH));
  });

  it("coupe entre une lettre et un accent sans forme composée, ou au milieu d'un drapeau : le nom reste trouvé", async () => {
    // « q » + accent aigu n'a pas de forme composée ; un drapeau est fait de
    // deux points de code. La coupe peut les séparer : la recherche coupée
    // reste un début de la recherche entière, donc le nom est trouvé.
    const debut = "x".repeat(MAX_SEARCH_LENGTH - 1);
    const noms = [`${debut}q́.png`, `${debut}\u{1F1EB}\u{1F1F7}.png`];
    const ids: string[] = [];
    for (const name of noms) {
      const [row] = await f.handle.db
        .insert(media)
        .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 1, mimeType: "image/png" })
        .returning();
      ids.push(row!.id);
    }
    try {
      for (const [i, nom] of noms.entries()) {
        expect(Array.from(cleanSearch(nom))).toHaveLength(MAX_SEARCH_LENGTH);
        expect(await cherche(f.ctx.a, nom)).toContain(ids[i]);
        expect(await cherche(f.ctx.adminAsA, nom)).toContain(ids[i]);
        expect(await cherche(f.ctx.b, nom)).toEqual([]);
      }
    } finally {
      for (const id of ids) await f.handle.db.delete(media).where(sql`${media.id} = ${id}`);
    }
  });
});
