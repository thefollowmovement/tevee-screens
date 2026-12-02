// QA T14u (tour 2) : cas limites de la recherche de la médiathèque
// (`cleanSearch` + `translate` SQL, src/server/auth/repositories/media.ts).
// Espace ordinaire / insécable / fine insécable dans les deux sens, emojis
// composés copiés-collés avec ou sans liants, jokers LIKE (`%`, `_`, `\`)
// mêlés d'insécables, caractère nul et moitiés d'emoji dans la recherche,
// recherche vide ou invisible, recherche très longue, et isolation (client A,
// client B, admin « ouvrir l'espace », admin global, gérant). Les clients A et
// B ont des médias aux noms IDENTIQUES : une fuite se verrait tout de suite.
// Noms écrits directement en base, sous la forme que produit
// `cleanDisplayName` (insécables seules, liants entre deux caractères
// visibles). Caractères invisibles écrits en échappements.
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { media } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { cleanSearch, MAX_SEARCH_LENGTH } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;
const FAMILLE_SANS_LIANTS = "\u{1F468}\u{1F469}\u{1F467}";
const ARC_EN_CIEL = `\u{1F3F3}\u{FE0F}${ZWJ}\u{1F308}`;
/** « می\u200cخواهم » (persan) : l'anti-liant U+200C entre deux lettres. */
const PERSAN = `می${ZWNJ}خواهم`;
const PERSAN_SANS_LIANT = "میخواهم";

const NOMS = {
  prixInsecables: `Prix${FINE}: 10${NBSP}€.png`,
  prixOrdinaire: "Promo 10 €.png",
  famille: `Menu ${FAMILLE}.png`,
  arcEnCiel: `Fierté ${ARC_EN_CIEL}.png`,
  jokers: `50%${NBSP}off_été.png`,
  barre: `back\\slash${NBSP}x.png`,
  persan: `${PERSAN}.png`,
} as const;
type Cle = keyof typeof NOMS;

let f: Fixture;
const idsA = {} as Record<Cle, string>;
const idsB = {} as Record<Cle, string>;
let tousA: string[];
let tousB: string[];
let gerantA: AccessContext;

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  for (const [cle, name] of Object.entries(NOMS) as [Cle, string][]) {
    const [a] = await db
      .insert(media)
      .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning();
    const [b] = await db
      .insert(media)
      .values({ clientId: f.ids.B, name, type: "image", sizeBytes: 1, mimeType: "image/png" })
      .returning();
    idsA[cle] = a!.id;
    idsB[cle] = b!.id;
  }
  tousA = [...Object.values(idsA), f.ids.mediaA].sort();
  tousB = [...Object.values(idsB), f.ids.mediaB].sort();
  gerantA = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
});
afterAll(async () => {
  await f.handle.close();
});

async function cherche(ctx: AccessContext, search: unknown): Promise<string[]> {
  return (await f.data.media.list(ctx, { search: search as string })).map((m) => m.id).sort();
}
function seulsA(...cles: Cle[]): string[] {
  return cles.map((c) => idsA[c]).sort();
}

describe("QA T14u tour 2 — espaces dans les deux sens", () => {
  it.each([
    ["ordinaire", "10 €"],
    ["insécable", `10${NBSP}€`],
    ["fine insécable", `10${FINE}€`],
    ["insécable + ordinaire (suite mélangée)", `10${NBSP} €`],
    ["plusieurs fines insécables", `10${FINE}${FINE}${FINE}€`],
  ])("recherche avec espace %s : trouve le nom à insécable ET le nom à espace ordinaire", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("prixInsecables", "prixOrdinaire"));
  });

  it.each([
    ["ordinaire", "Prix : 10"],
    ["insécable", `Prix${NBSP}:${NBSP}10`],
    ["fine insécable (comme le nom)", `Prix${FINE}:${FINE}10`],
  ])("début du nom « Prix : 10 » (fine insécable dans le nom) tapé avec espace %s : trouvé", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("prixInsecables"));
  });

  it("chaque nom copié-collé tel quel (avec insécables et liants) : retrouve ce média, et seulement chez A", async () => {
    for (const [cle, name] of Object.entries(NOMS) as [Cle, string][]) {
      const found = await cherche(f.ctx.a, name);
      expect(found, cle).toContain(idsA[cle]);
      expect(found.every((id) => tousA.includes(id)), cle).toBe(true);
    }
  });

  it("insécable en début ou en fin de recherche : ignorée comme une espace ordinaire", async () => {
    expect(await cherche(f.ctx.a, `${NBSP}${FINE}Promo 10${NBSP}`)).toEqual(seulsA("prixOrdinaire"));
  });
});

describe("QA T14u tour 2 — emojis composés", () => {
  it.each([
    ["avec liants", FAMILLE],
    ["sans liants", FAMILLE_SANS_LIANTS],
    ["avec anti-liants U+200C au lieu des liants", `\u{1F468}${ZWNJ}\u{1F469}${ZWNJ}\u{1F467}`],
    ["liants doublés", `\u{1F468}${ZWJ}${ZWJ}\u{1F469}${ZWJ}${ZWJ}\u{1F467}`],
    ["précédé du mot, espace insécable", `Menu${NBSP}${FAMILLE}`],
    ["fin seulement (👩\u200d👧)", `\u{1F469}${ZWJ}\u{1F467}`],
  ])("famille %s : trouvée", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("famille"));
  });

  it.each([
    ["avec liant", ARC_EN_CIEL],
    ["sans liant (sélecteur de variante gardé)", `\u{1F3F3}\u{FE0F}\u{1F308}`],
  ])("drapeau arc-en-ciel %s : trouvé", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("arcEnCiel"));
  });

  it.each([
    ["avec anti-liant", PERSAN],
    ["sans anti-liant", PERSAN_SANS_LIANT],
  ])("mot persan %s : trouvé", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("persan"));
  });
});

describe("QA T14u tour 2 — jokers LIKE et insécables", () => {
  it.each([
    ["50% insécable off", `50%${NBSP}off`],
    ["50% ordinaire off", "50% off"],
    ["50% fine off_", `50%${FINE}off_`],
    ["% seul", "%"],
    ["% entouré d'insécables", `${NBSP}%${NBSP}`],
    ["% suivi d'une insécable", `%${NBSP}`],
    ["_ seul", "_"],
    ["off_été", "off_été"],
  ])("%s : trouve seulement le nom qui contient vraiment ces jokers", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA("jokers"));
  });

  it.each([
    ["% suivi de _", "%_"],
    ["% pris comme joker", "50%été"],
    ["_ pris comme joker", "o_f"],
    ["% entre insécables pris comme joker", `Prix${NBSP}%${NBSP}€`],
  ])("%s : rien (jokers pris au pied de la lettre)", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual([]);
  });

  it("barre oblique inverse + insécable : prise au pied de la lettre", async () => {
    expect(await cherche(f.ctx.a, "\\")).toEqual(seulsA("barre"));
    expect(await cherche(f.ctx.a, `\\slash${NBSP}x`)).toEqual(seulsA("barre"));
    expect(await cherche(f.ctx.a, "\\%")).toEqual([]);
  });
});

describe("QA T14u tour 2 — caractère nul, moitiés d'emoji : jamais d'erreur de la base", () => {
  it.each([
    ["nul au milieu d'un mot", "Pro\u0000mo 10", ["prixOrdinaire"]],
    ["nul entre 10 et l'insécable", `10\u0000${NBSP}€`, ["prixInsecables", "prixOrdinaire"]],
    ["nul à la place d'un liant", `\u{1F468}\u0000\u{1F469}`, ["famille"]],
    ["moitié haute collée à un emoji complet", `\ud83d${FAMILLE}`, ["famille"]],
    ["moitié basse en fin de mot", `Menu\udc68`, ["famille"]],
    ["liant puis moitié haute (emoji coupé)", `\u{1F468}${ZWJ}\ud83d`, ["famille"]],
    ["% puis nul puis _", "%\u0000_", [] as Cle[]],
    ["nul + barre inverse + insécable", `\\\u0000slash${NBSP}x`, ["barre"]],
  ])("%s : résultat attendu, sans erreur", async (_l, search, attendu) => {
    expect(await cherche(f.ctx.a, search)).toEqual(seulsA(...(attendu as Cle[])));
  });
});

describe("QA T14u tour 2 — recherche vide ou invisible : comme sans recherche, toujours dans le périmètre", () => {
  it.each([
    ["vide", ""],
    ["liants seuls", `${ZWJ}${ZWNJ}${ZWJ}`],
    ["insécables seules", `${NBSP}${FINE}${NBSP}`],
    ["liants et insécables mêlés", `${ZWJ}${NBSP}${ZWNJ}${FINE} `],
    ["caractère nul seul", "\u0000"],
    ["moitiés d'emoji seules (inversées)", "\udc68\ud83d"],
    ["U+FEFF et U+200B", "\ufeff\u200b"],
    ["pas un texte (tableau)", ["Promo"]],
    ["pas un texte (nombre)", 10],
  ])("%s : tous les médias du client A, aucun du client B", async (_l, search) => {
    expect(await cherche(f.ctx.a, search)).toEqual(tousA);
  });

  it("même recherche invisible pour le client B : seulement ses médias", async () => {
    expect(await cherche(f.ctx.b, `${ZWJ}${NBSP}`)).toEqual(tousB);
  });

  it("cleanSearch : rien que des invisibles → chaîne vide", () => {
    expect(cleanSearch(`${ZWJ}${NBSP}\u0000\ud83d${FINE}`)).toBe("");
  });
});

describe("QA T14u tour 2 — longueur", () => {
  it("300 insécables puis « Promo 10 » : les insécables ne mangent pas la longueur, trouvé", async () => {
    expect(await cherche(f.ctx.a, `${NBSP.repeat(300)}Promo${NBSP}10`)).toEqual(seulsA("prixOrdinaire"));
  });

  it("300 liants puis la famille : les liants ne mangent pas la longueur, trouvée", async () => {
    expect(await cherche(f.ctx.a, `${ZWJ.repeat(300)}${FAMILLE}`)).toEqual(seulsA("famille"));
  });

  it("recherche coupée à la longueur maximale au milieu d'emojis : jamais de moitié d'emoji, pas d'erreur", async () => {
    const search = `${"x".repeat(MAX_SEARCH_LENGTH - 1)}${FAMILLE}`;
    const cleaned = cleanSearch(search);
    expect(cleaned.isWellFormed()).toBe(true);
    expect(Array.from(cleaned)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(await cherche(f.ctx.a, search)).toEqual([]);
  });
});

describe("QA T14u tour 2 — isolation par la recherche", () => {
  const recherches: [string, string][] = [
    ["insécable", `10${NBSP}€`],
    ["ordinaire", "10 €"],
    ["famille avec liants", FAMILLE],
    ["famille sans liants", FAMILLE_SANS_LIANTS],
    ["joker", "%"],
    ["persan", PERSAN],
  ];

  it.each(recherches)("client B, recherche %s : seulement ses propres médias, jamais ceux de A", async (_l, search) => {
    const found = await cherche(f.ctx.b, search);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((id) => tousB.includes(id))).toBe(true);
    expect(found.some((id) => tousA.includes(id))).toBe(false);
  });

  it.each(recherches)("admin dans l'espace de A, recherche %s : seulement les médias de A", async (_l, search) => {
    const found = await cherche(f.ctx.adminAsA, search);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((id) => tousA.includes(id))).toBe(true);
  });

  it.each(recherches)("gérant de A, recherche %s : jamais un média de B", async (_l, search) => {
    const found = await cherche(gerantA, search);
    expect(found.some((id) => tousB.includes(id))).toBe(false);
  });

  it("admin global (hors espace) : trouve les deux clients (vue Tevee)", async () => {
    expect(await cherche(f.ctx.admin, `10${NBSP}€`)).toEqual(
      [idsA.prixInsecables, idsA.prixOrdinaire, idsB.prixInsecables, idsB.prixOrdinaire].sort(),
    );
  });

  it("recherche + identifiants d'un autre client : rien (les identifiants de B sont ignorés pour A)", async () => {
    const found = (await f.data.media.list(f.ctx.a, { search: FAMILLE, ids: [idsB.famille] })).map((m) => m.id);
    expect(found).toEqual([]);
  });

  it("recherche de l'identifiant d'un média de B comme texte : rien chez A", async () => {
    expect(await cherche(f.ctx.a, idsB.famille)).toEqual([]);
  });

  it("aucune écriture : la recherche ne modifie aucun nom", async () => {
    const rows = await f.handle.db
      .select({ id: media.id, name: media.name })
      .from(media)
      .where(inArray(media.id, [...Object.values(idsA), ...Object.values(idsB)]));
    for (const row of rows) {
      const cle = (Object.keys(idsA) as Cle[]).find((c) => idsA[c] === row.id || idsB[c] === row.id)!;
      expect(row.name).toBe(NOMS[cle]);
    }
  });
});
