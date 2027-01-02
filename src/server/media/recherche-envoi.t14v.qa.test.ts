// QA T14v : parcours réel « j'envoie un fichier depuis un Mac (nom en forme
// décomposée, NFD), puis je le cherche dans la médiathèque » :
// `POST /api/medias?nom=…` \u2192 `handleUploadRequest` \u2192 `cleanDisplayName`
// (nom gardé en NFC) \u2192 base ; puis `listLibrary` \u2192 `cleanSearch` +
// `searchableText`. Le nom n'est PAS renommé : c'est le nom gardé à l'envoi.
// Isolation : client B (même nom envoyé de son côté) et admin « dans l'espace ».
// Accents combinants, jamos et invisibles écrits en échappements.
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

const AIGU = "\u0301";
const GRAVE = "\u0300";
const CIRC = "\u0302";
const ZWJ = "\u200d";
const NBSP = "\u00a0";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;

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

async function send(name: string, who: "a" | "b"): Promise<{ id: string; name: string }> {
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

/** (libellé, nom d'origine sur le disque d'un Mac, recherches qui doivent le retrouver). */
const CAS: [string, string, string[]][] = [
  [
    "accents français décomposés",
    `Cre${GRAVE}me bru${CIRC}le${AIGU}e de Noe\u0308l.png`,
    ["Crème brûlée", "CRÈME BRÛLÉE", `bru${CIRC}le${AIGU}e`, "Noël"],
  ],
  [
    "NFD + insécable + emoji composé",
    `Gou${CIRC}ter${NBSP}${FAMILLE}${NBSP}spe${AIGU}cial.png`,
    [`Goûter ${FAMILLE} spécial`, `goûter \u{1F468}\u{1F469}\u{1F467}`, "écial"],
  ],
  [
    // (Pas de `\` ici : à l'envoi, c'est un séparateur de dossier, retiré
    // avec ce qui le précède ; `\` est couvert par le renommage dans
    // src/server/auth/recherche-medias.t14v.qa.test.ts.)
    "jokers avec accents décomposés",
    `Soire${AIGU}e 100% de${AIGU}j_a${GRAVE}.png`,
    ["Soirée 100% déj_à", "100%", "déj_", `_a${GRAVE}`],
  ],
  [
    "hangûl en jamos (NFD)",
    "\u1112\u1161\u11ab\u1100\u1173\u11af \u1106\u1166\u1102\u1172.png",
    ["\ud55c\uae00 \uba54\ub274", "\u1112\u1161\u11ab\u1100\u1173\u11af"],
  ],
  [
    "invisible entre lettre et accent (nom gardé en « e + accent »)",
    `Cafe\u200b${AIGU} gourmand.png`,
    ["Café gourmand", `Cafe${AIGU} gourmand`],
  ],
];

describe("QA T14v — fichier envoyé depuis un Mac (NFD), retrouvé par la recherche", () => {
  it.each(CAS)("%s", async (_l, origine, recherches) => {
    const deA = await send(origine, "a");
    const deB = await send(origine, "b");
    for (const search of [origine, origine.normalize("NFC"), deA.name, ...recherches]) {
      const label = JSON.stringify(search);
      const vusParA = await cherche(b.ctx.a, search);
      expect(vusParA, label).toContain(deA.id);
      expect(vusParA, label).not.toContain(deB.id);
      const vusParAdmin = await cherche(adminInA, search);
      expect(vusParAdmin, label).toContain(deA.id);
      expect(vusParAdmin, label).not.toContain(deB.id);
      const vusParB = await cherche(b.ctx.b, search);
      expect(vusParB, label).toContain(deB.id);
      expect(vusParB, label).not.toContain(deA.id);
    }
  });

  it("`%` et `_` ne servent pas de jokers : « 100x » ne trouve pas « 100% »", async () => {
    const vrai = await send(`Remise 100% e${AIGU}te${AIGU}.png`, "a");
    const leurre = await send(`Remise 100x e${AIGU}teZ.png`, "a");
    const parPourcent = await cherche(b.ctx.a, `100% été`);
    expect(parPourcent).toContain(vrai.id);
    expect(parPourcent).not.toContain(leurre.id);
    const parSouligne = await cherche(b.ctx.a, `e${AIGU}t_`);
    expect(parSouligne).not.toContain(vrai.id);
    expect(parSouligne).not.toContain(leurre.id);
  });
});
