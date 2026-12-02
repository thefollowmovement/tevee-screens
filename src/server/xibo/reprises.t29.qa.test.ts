// QA T29 (tour 1), côté client Xibo : cas limites
//   - rapport d'utilisation : `layoutId` aux valeurs limites ("0", "-1", " 5",
//     "5 ", "1e3", "0x10", très long, sauts de ligne, chiffres pleine chasse…) ;
//     un seul `layoutId` refusé fait échouer tout le rapport (jamais « aucun
//     layout ») ;
//   - `isLayoutPresent` : 404 de formes variées (JSON tronqué, message non
//     texte, « error » en liste, très grosse page HTML, type de contenu
//     trompeur), autres codes (410, 500), coupure réseau, token expiré, et
//     aucune « mémoire » d'un 404 de proxy d'un appel à l'autre.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboError, XiboNotFoundError, XiboUnexpectedResponseError } from "./errors";
import { demarrerBanc, type Banc } from "./test-utils";

let banc: Banc;

beforeAll(async () => {
  banc = await demarrerBanc();
});
afterAll(async () => {
  await banc.mock.stop();
});
beforeEach(() => {
  banc.mock.reset();
});

const c = () => banc.client;

async function erreurDe(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("aucune erreur levée");
}

function rapport(path: string, body: string) {
  banc.mock.control({ type: "http", path, method: "GET", status: 200, body, contentType: "application/json", headers: { "X-Total-Count": "0" } });
}
const rapportPlaylist = (body: string) => rapport("/api/playlist/usage/layouts/*", body);
const rapportMedia = (body: string) => rapport("/api/library/usage/layouts/*", body);

describe("QA T29 — `layoutId` limites dans les rapports d'utilisation", () => {
  it.each([
    ["« 007 » (zéros en tête)", '"007"', 7],
    ["plus grand entier sûr en texte", '"9007199254740991"', 9007199254740991],
    ["très long texte de zéros puis 5", JSON.stringify(`${"0".repeat(300)}5`), 5],
    ["nombre « 5.0 » en JSON (même nombre que 5)", "5.0", 5],
    ["nombre", "289", 289],
  ])("`layoutId` %s : accepté et converti", async (_titre, valeur, attendu) => {
    rapportPlaylist(`[{"layoutId":${valeur},"layout":"L"}]`);
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([{ layoutId: attendu, layout: "L" }]);
  });

  it.each([
    ["« 0 »", '"0"'],
    ["« 00 »", '"00"'],
    ["« -1 »", '"-1"'],
    ["« +5 »", '"+5"'],
    ["« ' 5' »", '" 5"'],
    ["« '5 ' »", '"5 "'],
    ["« 5 » + saut de ligne", '"5\\n"'],
    ["tabulation + « 5 »", '"\\t5"'],
    ["« 1e3 »", '"1e3"'],
    ["« 0x10 »", '"0x10"'],
    ["« 0b11 »", '"0b11"'],
    ["« 5_000 »", '"5_000"'],
    ["« 5,0 »", '"5,0"'],
    ["« 5.0 » en texte", '"5.0"'],
    ["chiffres pleine chasse", '"１２"'],
    ["« Infinity »", '"Infinity"'],
    ["juste au-dessus de l'entier sûr", '"9007199254740992"'],
    ["très long (400 chiffres)", JSON.stringify("1".repeat(400))],
    ["nombre 0", "0"],
    ["nombre -1", "-1"],
    ["nombre 5.5", "5.5"],
    ["objet", '{"id":5}'],
    ["absent", undefined],
  ])("`layoutId` %s : erreur « réponse inattendue » (playlist ET média)", async (_titre, valeur) => {
    const ligne = valeur === undefined ? '{"layout":"L"}' : `{"layoutId":${valeur},"layout":"L"}`;
    rapportPlaylist(`[${ligne}]`);
    expect(await erreurDe(c().listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
    rapportMedia(`{"data":[${ligne}]}`);
    expect(await erreurDe(c().listLayoutsUsingMedia(5))).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("une seule ligne au `layoutId` invalide parmi des lignes valides (texte et nombre) : tout le rapport est en erreur", async () => {
    rapportPlaylist('[{"layoutId":"12","layout":"a"},{"layoutId":13,"layout":"b"},{"layoutId":"14 ","layout":"c"}]');
    expect(await erreurDe(c().listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
    rapportMedia('{"data":[{"layoutId":"12"},{"layoutId":"-13"}]}');
    expect(await erreurDe(c().listLayoutsUsingMedia(5))).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("autres champs en texte limite (campagne « 0 », dossier « -2 », état « 1e0 ») : ignorés, la ligne reste lisible par son `layoutId`", async () => {
    rapportPlaylist('[{"layoutId":"21","layout":"L","campaignId":"0","folderId":"-2","publishedStatusId":"x"}]');
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([{ layoutId: 21, layout: "L" }]);
  });
});

describe("QA T29 — isLayoutPresent : 404 de formes variées", () => {
  const panne = (status: number, body: string, contentType?: string, times?: number) =>
    banc.mock.control({
      type: "http",
      path: "/api/layout/status/*",
      method: "GET",
      status,
      body,
      ...(contentType ? { contentType } : {}),
      ...(times ? { times } : {}),
    });

  async function inattendue(status = 404) {
    const erreur = await erreurDe(c().isLayoutPresent(77));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur).not.toBeInstanceOf(XiboNotFoundError);
    expect((erreur as XiboError).status).toBe(status);
  }

  it("corps d'erreur de Xibo servi avec un type « text/html » : c'est le corps qui compte → absent", async () => {
    panne(404, '{"error":{"message":"Layout not found","code":404,"data":[]}}', "text/html");
    expect(await c().isLayoutPresent(77)).toBe(false);
  });

  it("corps d'erreur de Xibo avec champs en plus (success, id) → absent", async () => {
    panne(404, '{"success":false,"id":0,"error":{"message":"Not Found","code":404,"data":{"property":null}}}', "application/json");
    expect(await c().isLayoutPresent(77)).toBe(false);
  });

  it.each([
    ["JSON tronqué", '{"error":{"message":"Layout not found"'],
    ["message numérique", '{"error":{"message":404,"code":404}}'],
    ["message null", '{"error":{"message":null}}'],
    ["« error » en liste", '{"error":[{"message":"Layout not found"}]}'],
    ["liste vide", "[]"],
    ["texte brut « Not Found »", "Not Found"],
    ["« message » à la racine et « error » vide", '{"message":"Layout not found","error":{}}'],
    ["très grosse page HTML", `<html><body>${"<p>404 Not Found</p>".repeat(3000)}</body></html>`],
  ])("404 %s → « réponse inattendue », jamais « absent »", async (_titre, body) => {
    panne(404, body, "application/json");
    await inattendue();
  });

  it("410 Gone, même avec le corps d'erreur de Xibo → erreur, jamais « absent »", async () => {
    panne(410, '{"error":{"message":"Gone","code":410}}', "application/json");
    const erreur = await erreurDe(c().isLayoutPresent(77));
    expect(erreur).toBeInstanceOf(XiboError);
    expect(erreur).not.toBeInstanceOf(XiboNotFoundError);
  });

  it("500 avec le corps d'erreur de Xibo → erreur, jamais « absent »", async () => {
    panne(500, '{"error":{"message":"Layout not found","code":500}}', "application/json");
    const erreur = await erreurDe(c().isLayoutPresent(77));
    expect(erreur).toBeInstanceOf(XiboError);
    expect(erreur).not.toBeInstanceOf(XiboNotFoundError);
  });

  it("coupure réseau → erreur, jamais « absent »", async () => {
    banc.mock.control({ type: "http", path: "/api/layout/status/*", method: "GET", network: true });
    const erreur = await erreurDe(c().isLayoutPresent(77));
    expect(erreur).toBeInstanceOf(Error);
  });

  it("404 de proxy une fois, puis Xibo répond : le second appel relit vraiment (présent), sans mémoire du 404", async () => {
    const playlist = await c().createPlaylist({ name: "QA T29" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    panne(404, "<html>404</html>", undefined, 1);
    const erreur = await erreurDe(c().isLayoutPresent(layout.layoutId));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(await c().isLayoutPresent(layout.layoutId)).toBe(true);
  });

  it("token expiré : nouveau token, puis vraie réponse (présent → oui, supprimé → non)", async () => {
    const playlist = await c().createPlaylist({ name: "QA T29 token" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    banc.mock.control({ type: "expireTokens" });
    expect(await c().isLayoutPresent(layout.layoutId)).toBe(true);
    await c().deleteLayout(layout.layoutId);
    banc.mock.control({ type: "expireTokens" });
    expect(await c().isLayoutPresent(layout.layoutId)).toBe(false);
  });

  it("le message d'un 404 de proxy n'est pas repris comme message de Xibo", async () => {
    panne(404, '{"message":"Not Found"}', "application/json");
    const erreur = (await erreurDe(c().isLayoutPresent(77))) as XiboError;
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(erreur.message).toContain("404");
  });
});
