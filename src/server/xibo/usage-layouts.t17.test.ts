// T17 : réponse réelle de Xibo 4.5.6 pour GET /playlist/usage/layouts/{playlistId}
// quand aucun layout n'utilise la playlist (relevée par Mehdi) :
//   200, X-Total-Count: 0, {"data":"Specified Playlist item is not in use."}
// → liste vide. Toute autre forme inconnue reste une erreur.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAYLIST_NOT_IN_USE } from "../../../mock-xibo/server";
import { XiboUnexpectedResponseError } from "./errors";
import { demarrerBanc, SECRET_DE_TEST, type Banc } from "./test-utils";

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
const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';

/** Remplace la réponse de la route par un corps brut JSON et des en-têtes choisis. */
function reponse(body: string, headers: Record<string, string> = {}) {
  banc.mock.control({
    type: "http",
    path: "/api/playlist/usage/layouts/*",
    method: "GET",
    status: 200,
    body,
    contentType: "application/json",
    headers,
  });
}

async function playlistNeuve() {
  return c().createPlaylist({ name: "Playlist T17" });
}

async function erreurDe(promesse: Promise<unknown>): Promise<unknown> {
  try {
    await promesse;
  } catch (e) {
    return e;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

/** Lecture brute de la route du Xibo simulé (statut, en-tête, corps texte). */
async function lectureBrute(playlistId: number) {
  const t = await fetch(`${banc.mock.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=exemple&client_secret=${SECRET_DE_TEST}`,
  });
  const { access_token } = (await t.json()) as { access_token: string };
  const r = await fetch(`${banc.mock.url}/api/playlist/usage/layouts/${playlistId}`, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  return { status: r.status, total: r.headers.get("X-Total-Count"), type: r.headers.get("Content-Type"), corps: await r.text() };
}

describe("T17 — Xibo simulé : GET /playlist/usage/layouts/{playlistId}", () => {
  it("playlist jamais utilisée : exactement la réponse du vrai Xibo 4.5.6", async () => {
    const playlist = await playlistNeuve();
    const brut = await lectureBrute(playlist.playlistId);
    expect(brut.status).toBe(200);
    expect(brut.total).toBe("0");
    expect(brut.type).toContain("application/json");
    expect(JSON.parse(brut.corps)).toEqual({ data: "Specified Playlist item is not in use." });
    expect(PLAYLIST_NOT_IN_USE).toBe("Specified Playlist item is not in use.");
  });

  // T22 : forme relevée sur le vrai Xibo 4.5.6 (Mehdi, 2026-12-02) : liste brute
  // d'objets layout complets ET `X-Total-Count: 0` malgré la ligne (avant : « = nombre de lignes »).
  it("playlist utilisée par un layout : liste brute d'objets layout complets, X-Total-Count: 0 (comme le vrai Xibo)", async () => {
    const playlist = await playlistNeuve();
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    const brut = await lectureBrute(playlist.playlistId);
    expect(brut.status).toBe(200);
    expect(brut.total).toBe("0");
    expect(JSON.parse(brut.corps)).toEqual([
      expect.objectContaining({ layoutId: layout.layoutId, campaignId: layout.campaignId, publishedStatusId: 2, campaignType: "playlist", folderId: 1, regions: [] }),
    ]);
    const lignes = JSON.parse(brut.corps) as { layoutId: number }[];
    expect(lignes.map((l) => l.layoutId)).toEqual([layout.layoutId]);
  });

  it("playlist inconnue : toujours 404", async () => {
    expect((await lectureBrute(987654)).status).toBe(404);
  });
});

describe("T17 — client listLayoutsUsingPlaylist", () => {
  it("contre le Xibo simulé : playlist neuve → [], puis le layout créé est listé", async () => {
    const playlist = await playlistNeuve();
    expect(await c().listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([]);
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    expect((await c().listLayoutsUsingPlaylist(playlist.playlistId)).map((l) => l.layoutId)).toEqual([layout.layoutId]);
  });

  it("corps réel du vrai Xibo + X-Total-Count: 0 → liste vide", async () => {
    reponse(CORPS_REEL, { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([
    ["X-Total-Count absent", {}],
    ["X-Total-Count: 1", { "X-Total-Count": "1" }],
    ["X-Total-Count: 2", { "X-Total-Count": "2" }],
    ["X-Total-Count vide", { "X-Total-Count": "" }],
    ["X-Total-Count: 00", { "X-Total-Count": "00" }],
    ["X-Total-Count: 0.0", { "X-Total-Count": "0.0" }],
    ["X-Total-Count non numérique", { "X-Total-Count": "zero" }],
  ])("corps réel mais %s → erreur (jamais « aucun layout » par défaut)", async (_titre, headers) => {
    reponse(CORPS_REEL, headers);
    const erreur = await erreurDe(c().listLayoutsUsingPlaylist(604));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain("GET /playlist/usage/layouts/{playlistId}");
  });

  it.each([
    ["objet vide", "{}"],
    ["data null", '{"data":null}'],
    ["data nombre", '{"data":0}'],
    ["data objet", '{"data":{}}'],
    ["data booléen", '{"data":false}'],
    ["message sans data", '{"message":"Specified Playlist item is not in use."}'],
    ["chaîne seule", '"Specified Playlist item is not in use."'],
    ["null", "null"],
    ["nombre", "0"],
  ])("forme inconnue (%s) avec X-Total-Count: 0 → erreur", async (_titre, body) => {
    reponse(body, { "X-Total-Count": "0" });
    const erreur = await erreurDe(c().listLayoutsUsingPlaylist(604));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("formes déjà acceptées : liste et { data: [...] }, avec ou sans en-tête", async () => {
    reponse('[{"layoutId":5,"layout":"Plein écran"}]');
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([{ layoutId: 5, layout: "Plein écran" }]);
    banc.mock.clearFaults();

    reponse('{"data":[{"layoutId":7},{"layoutId":9}]}', { "X-Total-Count": "2" });
    expect((await c().listLayoutsUsingPlaylist(604)).map((l) => l.layoutId)).toEqual([7, 9]);
    banc.mock.clearFaults();

    reponse("[]", { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([]);
    banc.mock.clearFaults();

    reponse('{"data":[]}', { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it("ligne sans layoutId entier : toujours une erreur", async () => {
    reponse('{"data":[{"layout":"sans id"}]}', { "X-Total-Count": "1" });
    expect(await erreurDe(c().listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
    banc.mock.clearFaults();
    // T29 : `"5"` (texte fait uniquement de chiffres) est maintenant accepté et
    // converti (src/server/xibo/reprises.t29.test.ts) ; un texte qui n'est pas
    // un entier reste une erreur.
    reponse('[{"layoutId":"5a"}]');
    expect(await erreurDe(c().listLayoutsUsingPlaylist(604))).toBeInstanceOf(XiboUnexpectedResponseError);
  });
});
