// T14u : recherche de la médiathèque cohérente avec les noms gardés
// (insécables et liants d'emoji composé). Espace ordinaire ou insécable dans
// la recherche : trouve l'une ou l'autre dans le nom ; emoji composé avec ou
// sans ses liants : trouvé. Isolation et échappement des jokers inchangés.
// Caractères invisibles écrits en échappements.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "./test-fixtures";

const ZWJ = "\u200d";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
  await f.data.media.update(f.ctx.a, f.ids.mediaA, { name: `Prix${FINE}: 10${NBSP}\u20ac ${FAMILLE} 50%_off.png` });
});
afterAll(async () => {
  await f.handle.close();
});

async function ids(ctx: Fixture["ctx"]["a"], search: string): Promise<string[]> {
  return (await f.data.media.list(ctx, { search })).map((m) => m.id);
}

describe("T14u — recherche d'un nom gardé", () => {
  it.each([
    ["espace ordinaire", "10 \u20ac"],
    ["insécable", `10${NBSP}\u20ac`],
    ["fine insécable au lieu de l'insécable", `10${FINE}\u20ac`],
    ["nom exact", `Prix${FINE}: 10${NBSP}\u20ac ${FAMILLE} 50%_off.png`],
    ["emoji composé avec liants", FAMILLE],
    ["emoji composé sans liants", "\u{1F468}\u{1F469}\u{1F467}"],
    ["majuscules", "PRIX : 10"],
  ])("%s : trouvé", async (_label, search) => {
    expect(await ids(f.ctx.a, search)).toEqual([f.ids.mediaA]);
  });

  // Choix : un morceau d'emoji composé (ici « 👨 » seul) retrouve aussi le
  // nom, comme n'importe quel morceau de nom. Recherche « contient », pas
  // « graphème entier » : plus simple, et un commerçant qui tape 👨 s'attend
  // à voir ses fichiers « famille ».
  it("emoji partiel (« homme » seul d'une famille) : trouvé aussi", async () => {
    expect(await ids(f.ctx.a, "\u{1F468}")).toEqual([f.ids.mediaA]);
  });

  it.each([
    ["moitié d'emoji (haute)", "\ud83d"],
    ["moitié d'emoji (basse)", "\udc68"],
    ["caractère nul", "10\u0000\u00a0\u20ac"],
    ["liant seul", "\u200d"],
    ["insécables seules", `${NBSP}${FINE}`],
  ])("%s : jamais d'erreur de la base", async (_label, search) => {
    await expect(f.data.media.list(f.ctx.a, { search })).resolves.toBeInstanceOf(Array);
  });

  it("jokers LIKE toujours échappés", async () => {
    expect(await ids(f.ctx.a, "50%_off")).toEqual([f.ids.mediaA]);
    expect(await ids(f.ctx.a, "50%xoff")).toEqual([]);
    expect(await ids(f.ctx.a, "_")).toEqual([f.ids.mediaA]);
  });

  it("isolation : le client B ne trouve pas le média de A, même avec le nom exact", async () => {
    expect(await ids(f.ctx.b, `10${NBSP}\u20ac`)).toEqual([]);
    expect(await ids(f.ctx.b, FAMILLE)).toEqual([]);
  });
});
