// QA T14w : cas limites de la recherche de la médiathèque après les reprises
// (règle asymétrique des contrôles, coupe faite par `cleanSearch` seul).
// - recherche très longue (milliers de caractères, invisibles en masse) :
//   ni erreur ni lenteur, et la partie utile est encore trouvée ;
// - anciens noms (insérés directement, comme avant T14t) avec CRLF, suites de
//   contrôles, contrôle en début / fin de nom, contrôle collé à un accent ;
// - caractère nul : refusé par PostgreSQL à l'insertion, retiré de la recherche ;
// - majuscules (accentuées comprises) + contrôles ;
// - isolation : chaque nom existe chez A et chez B, B ne voit jamais ceux de A,
//   l'admin dans l'espace de A ne voit que ceux de A.
// Caractères de contrôle et accents combinants écrits en échappements.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { media } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { cleanSearch, MAX_SEARCH_LENGTH, nameSearchCharacters } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const NOMS = {
  crlf: "Zorglub\r\n\r\nsoupe.png",
  suite: "Zorglub\t\u0001\n\u007f\u0085\u000b\u009f  potage.png",
  debut: "\t\u0001Zorglub affiche.png",
  fin: "Zorglub vitrine.png\r\n\u0007",
  accent: "Zorglub Cafe\u0001́ noir.png",
  majuscules: "ZORGLUB\tÉTÉ\u0001 CRÈME.PNG",
  pourcent: "Zorglub 100%\tbio.png",
  seulControles: "\u0001\u0002\u0003",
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

/** A, B et l'admin dans l'espace de A : chacun ne trouve que ses propres médias, exactement ceux-là. */
async function trouveSeulement(search: string, ...cles: Cle[]): Promise<void> {
  const deA = cles.map((c) => idsA[c]).sort();
  const deB = cles.map((c) => idsB[c]).sort();
  expect(await cherche(f.ctx.a, search), JSON.stringify(search)).toEqual(deA);
  expect(await cherche(f.ctx.b, search), JSON.stringify(search)).toEqual(deB);
  expect(await cherche(f.ctx.adminAsA, search), JSON.stringify(search)).toEqual(deA);
}

describe("QA T14w — recherche très longue", () => {
  it("200 000 caractères (lettres, tabulations, invisibles) : nettoyée vite, bornée à MAX_SEARCH_LENGTH", () => {
    const enorme = ["a".repeat(100_000), "\t".repeat(50_000), "​".repeat(50_000)].join("");
    const debut = performance.now();
    const propre = cleanSearch(enorme);
    const duree = performance.now() - debut;
    expect(Array.from(propre)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(propre).toBe("a".repeat(MAX_SEARCH_LENGTH));
    expect(duree).toBeLessThan(1500);
  });

  it("50 000 invisibles et 20 000 contrôles avant le texte utile : le nom est trouvé, chez soi seulement", async () => {
    const colle = `${"​⁠﻿".repeat(17_000)}${"\u0001\t\r\n".repeat(5_000)}Zorglub soupe`;
    expect(cleanSearch(colle)).toBe("Zorglub soupe");
    const debut = performance.now();
    await trouveSeulement(colle, "crlf");
    expect(performance.now() - debut).toBeLessThan(5000);
  });

  it("10 000 espaces exotiques entre deux mots : une seule espace, nom trouvé", async () => {
    const colle = `Zorglub${" 　  ".repeat(2_500)}potage`;
    expect(cleanSearch(colle)).toBe("Zorglub potage");
    await trouveSeulement(colle, "suite");
  });

  it("recherche faite seulement de contrôles en masse : liste complète du client, sans fuite de B", async () => {
    const vide = "\u0000\u0001\t\n\r\u007f\u0085".repeat(3_000);
    expect(cleanSearch(vide)).toBe("");
    const deA = await cherche(f.ctx.a, vide);
    const deAdminA = await cherche(f.ctx.adminAsA, vide);
    for (const id of Object.values(idsA)) {
      expect(deA).toContain(id);
      expect(deAdminA).toContain(id);
    }
    for (const id of Object.values(idsB)) {
      expect(deA).not.toContain(id);
      expect(deAdminA).not.toContain(id);
    }
  });

  it("le cache des caractères est calculé une fois (même objet rendu au second appel)", () => {
    expect(nameSearchCharacters()).toBe(nameSearchCharacters());
  });
});

describe("QA T14w — anciens noms avec contrôles", () => {
  it("CRLF répétés : « Zorglub soupe » trouvé (une seule espace pour toute la suite)", async () => {
    await trouveSeulement("Zorglub soupe", "crlf");
    await trouveSeulement("zorglub soupe.PNG", "crlf");
    // Pas deux espaces lues à la place de \r\n\r\n.
    await trouveSeulement("Zorglubsoupe");
  });

  it("suite mêlant contrôles blancs, autres contrôles et espaces : une seule espace", async () => {
    await trouveSeulement("Zorglub potage", "suite");
    await trouveSeulement("Zorglub potage.png", "suite");
  });

  it("contrôle en début de nom : le nom est trouvé par son début et par son nom entier", async () => {
    await trouveSeulement("Zorglub affiche", "debut");
    await trouveSeulement("Zorglub affiche.png", "debut");
    // Recherche commençant par une espace (coupée par cleanSearch) : trouvée aussi.
    await trouveSeulement(" \tZorglub affiche", "debut");
  });

  it("contrôles en fin de nom : nom trouvé par son nom entier", async () => {
    await trouveSeulement("Zorglub vitrine.png", "fin");
    await trouveSeulement("vitrine.png\r\n\u0007", "fin");
  });

  it("contrôle entre une lettre et son accent combinant : retiré avant NFC, « Café » trouvé", async () => {
    await trouveSeulement("Café noir", "accent");
    await trouveSeulement(`Café noir`, "accent");
    await trouveSeulement(`Cafe\u0001́ noir`, "accent");
  });

  it("majuscules accentuées + contrôles : trouvé en minuscules", async () => {
    await trouveSeulement("zorglub été crème", "majuscules");
    await trouveSeulement("ÉTÉ CRÈME.png", "majuscules");
  });

  it("caractère % du nom à côté d'une tabulation : « 100% bio » trouvé, « 100_ bio » et « % » non joker", async () => {
    await trouveSeulement("100% bio", "pourcent");
    await trouveSeulement("100_ bio");
    await trouveSeulement("Zorglub 1%");
  });

  it("nom fait seulement de contrôles : non trouvé par une lettre, présent dans la liste complète", async () => {
    // Le nom vu par la recherche est vide : aucune lettre ne le trouve.
    expect(await cherche(f.ctx.a, "Zorglub")).not.toContain(idsA.seulControles);
    // Recherche « \u0002 » = recherche vide (contrôle retiré) : liste complète.
    expect(cleanSearch("\u0002")).toBe("");
    const tout = await cherche(f.ctx.a, "\u0002");
    expect(tout).toContain(idsA.seulControles);
    expect(tout).not.toContain(idsB.seulControles);
  });

  it("caractère nul : refusé par PostgreSQL dans un nom ; retiré de la recherche", async () => {
    await expect(
      f.handle.db
        .insert(media)
        .values({ clientId: f.ids.A, name: "Zorglub\u0000nul.png", type: "image", sizeBytes: 1, mimeType: "image/png" })
        .returning(),
    ).rejects.toThrow();
    expect(cleanSearch("Zorglub\u0000 soupe")).toBe("Zorglub soupe");
    await trouveSeulement("Zorglub\u0000 soupe", "crlf");
  });

  it("admin global : voit les deux clients ; client A ne voit jamais un nom de B", async () => {
    expect(await cherche(f.ctx.admin, "Zorglub soupe")).toEqual([idsA.crlf, idsB.crlf].sort());
    const deA = await cherche(f.ctx.a, "Zorglub");
    for (const id of Object.values(idsB)) expect(deA).not.toContain(id);
    expect(deA).toEqual(
      (Object.keys(NOMS) as Cle[])
        .filter((c) => c !== "seulControles")
        .map((c) => idsA[c])
        .sort(),
    );
  });
});
