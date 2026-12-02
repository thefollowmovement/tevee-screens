// QA T14u (tour 2) : parcours réel « j'envoie un fichier, puis je le cherche
// dans la médiathèque en collant son nom d'origine » (`POST /api/medias?nom=…`
// → `handleUploadRequest` → `cleanDisplayName` → base ; puis `listLibrary`
// → `cleanSearch` + `translate` SQL). Le nom d'origine (tel que sur le disque
// du commerçant) et le nom gardé doivent toujours se retrouver, quels que
// soient les espaces et invisibles qu'il contient. Isolation : client B et
// admin « ouvrir l'espace ». Caractères invisibles écrits en échappements.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { AccessContext } from "@/server/auth/context";
import type { CurrentSession } from "@/server/auth/session";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { listLibrary } from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

const ZWJ = "\u200d";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;
/** Drapeau de l'Écosse : drapeau noir + caractères « tag » (catégorie Cf). */
const ECOSSE = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";

let b: Bench;
let deps: MediaServiceDeps;
let adminInA: AccessContext;

beforeAll(async () => {
  b = await createBench();
  deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
  adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
});
afterAll(async () => {
  await b?.close();
  await closeSharedDatabase();
});

function session(who: "a" | "b"): CurrentSession {
  const user = { id: "u", email: "x@example.com", name: "X", role: "client" as const };
  return who === "a"
    ? { sessionId: "s", user, ctx: b.ctx.a, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: false }
    : { sessionId: "s", user, ctx: b.ctx.b, client: { id: b.ids.B, name: "Boulangerie Martin" }, actingAs: false };
}

async function send(name: string, who: "a" | "b" = "a"): Promise<{ id: string; name: string }> {
  const url = new URL("http://app.example.com/api/medias");
  url.searchParams.set("nom", name);
  const headers = new Headers({
    host: "app.example.com",
    "content-type": "application/octet-stream",
    origin: "http://app.example.com",
    [SPACE_HEADER]: who === "a" ? b.ids.A : b.ids.B,
  });
  const request = new Request(url, {
    method: "POST",
    body: MAGIC.png() as BodyInit,
    headers,
    duplex: "half",
  } as RequestInit);
  const response = await handleUploadRequest(request, session(who), deps);
  const body = (await response.json()) as { media?: { id: string; name: string } };
  expect(response.status, name).toBe(201);
  return body.media!;
}

async function cherche(ctx: AccessContext, search: string): Promise<string[]> {
  return (await listLibrary(ctx, { search }, deps)).map((m) => m.id);
}

/** Noms d'origine (sur le disque du commerçant) qui doivent se retrouver en collant ce même nom. */
const ORIGINES: [string, string][] = [
  ["suite d'insécables", `Café${NBSP}${NBSP}${FINE}: 5${NBSP}€.png`],
  ["suite mélangée ordinaire + insécable", `Prix ${NBSP} 10${NBSP}€.png`],
  ["espace cadratin U+2003", "Menu\u2003midi.png"],
  ["espace idéographique U+3000", "Menu\u3000soir.png"],
  ["inversion du sens d'écriture U+202E au milieu", "Promo\u202edéj.png"],
  ["liant perdu à côté d'une espace", `Menu ${ZWJ}${FAMILLE}.png`],
  ["liants en tête et en fin", `${ZWJ}Brunch ${FAMILLE}${ZWJ}.png`],
  ["drapeau de l'Écosse (tags retirés des deux côtés)", `Match ${ECOSSE}.png`],
  ["U+200B et U+FEFF", "Go\u200bu\ufeffter.png"],
  ["tabulation (contrôle retiré des deux côtés)", "Plat\tdu jour.png"],
];

describe("QA T14u tour 2 — nom d'origine collé dans la recherche : retrouve le fichier envoyé", () => {
  it.each(ORIGINES)("%s", async (_l, origine) => {
    const envoye = await send(origine);
    expect(await cherche(b.ctx.a, origine)).toContain(envoye.id);
    // Et le nom affiché (gardé), recopié depuis la médiathèque, aussi.
    expect(await cherche(b.ctx.a, envoye.name)).toContain(envoye.id);
  });

  it("nom d'origine très long (> 100 caractères, emoji composé à la coupe) : ses 100 premiers caractères le retrouvent", async () => {
    const origine = `${"Grande promo ".repeat(7)}${FAMILLE}${" fin".repeat(30)}.png`;
    const envoye = await send(origine);
    expect(await cherche(b.ctx.a, origine)).toContain(envoye.id);
  });

  // DÉFAUT NON BLOQUANT (pré-existant, pas une régression de T14u) : le nom
  // gardé est mis en forme NFC (`cleanDisplayName`), la recherche ne l'est
  // pas (`cleanSearch`). Un nom accentué en forme décomposée (NFD, fréquent
  // pour les noms de fichiers venus d'un Mac : « e » + accent combinant),
  // collé tel quel dans la recherche, ne retrouve pas le fichier. Attendu :
  // `cleanSearch` normalise aussi en NFC. Taper le nom au clavier marche.
  it.fails("nom d'origine en forme décomposée (NFD, Mac) collé dans la recherche : retrouvé", async () => {
    const origine = "Cafe\u0301 cre\u0300me.png";
    const envoye = await send(origine);
    expect(envoye.name).toBe("Café crème.png");
    expect(await cherche(b.ctx.a, origine)).toContain(envoye.id);
  });

  // DÉFAUT NON BLOQUANT (très rare) : U+2028 / U+2029 (séparateurs de ligne
  // et de paragraphe) sont RETIRÉS du nom gardé (« Menuminuit »), mais lus
  // comme une ESPACE dans la recherche (`\s` de `cleanSearch`) : « Menu
  // minuit » ne retrouve pas « Menuminuit ». Attendu : même traitement des
  // deux côtés (retirés, ou espace des deux côtés).
  it.fails("séparateur de ligne U+2028 dans le nom d'origine collé dans la recherche : retrouvé", async () => {
    const origine = "Menu\u2028minuit.png";
    const envoye = await send(origine);
    expect(await cherche(b.ctx.a, origine)).toContain(envoye.id);
  });
});

describe("QA T14u tour 2 — isolation de la recherche après envoi réel", () => {
  it("A et B envoient le même nom piégé : chacun ne retrouve que le sien ; l'admin dans l'espace de A, que celui de A", async () => {
    const origine = `Isolation ${FAMILLE} 10${NBSP}€${FINE}!.png`;
    const deA = await send(origine, "a");
    const deB = await send(origine, "b");
    for (const search of [origine, deA.name, "€ !", "Isolation \u{1F468}\u{1F469}\u{1F467}", "isolation"]) {
      expect(await cherche(b.ctx.a, search), search).toEqual([deA.id]);
      expect(await cherche(b.ctx.b, search), search).toEqual([deB.id]);
      expect(await cherche(adminInA, search), search).toEqual([deA.id]);
    }
  });
});
