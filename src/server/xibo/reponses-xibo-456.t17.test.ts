// T17 / T18 : réponses réelles du Xibo 4.5.6 de Mehdi (relevées avec curl).
// - GET /playlist/usage/layouts/{playlistId}, playlist utilisée par aucun layout :
//   200, `X-Total-Count: 0`, `{"data":"Specified Playlist item is not in use."}`.
// - PUT /display/requestscreenshot/{displayId} : 200, corps `[]`.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAYLIST_NOT_IN_USE } from "../../../mock-xibo/server";
import { XiboUnexpectedResponseError } from "./errors";
import {
  attendre,
  demarrerBanc,
  SECRET_DE_TEST,
  type Banc,
} from "./test-utils";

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
const USAGE = "/api/playlist/usage/layouts/7";
const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';

/** Réponse 200 brute du « vrai Xibo » sur le rapport d'utilisation de la playlist 7. */
function reponseUsage(body: string, headers: Record<string, string> = {}) {
  banc.mock.control({
    type: "http",
    method: "GET",
    path: USAGE,
    body,
    contentType: "application/json",
    headers,
    times: 1,
  });
}

async function erreurDe(promesse: Promise<unknown>): Promise<unknown> {
  try {
    await promesse;
  } catch (error) {
    return error;
  }
  throw new Error("Une erreur était attendue");
}

describe("T17 — client : GET /playlist/usage/layouts/{playlistId}", () => {
  it("réponse exacte du vrai Xibo 4.5.6 (texte + X-Total-Count: 0) → aucun layout", async () => {
    reponseUsage(CORPS_REEL, { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("le texte du message n'est pas comparé (traduction possible) : autre texte + X-Total-Count: 0 → aucun layout", async () => {
    reponseUsage('{"data":"La playlist indiquée n\'est pas utilisée."}', {
      "X-Total-Count": "0",
    });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it.each([
    ["en-tête X-Total-Count absent", {}],
    ["X-Total-Count: 1", { "X-Total-Count": "1" }],
    ["X-Total-Count: 2", { "X-Total-Count": "2" }],
    ["X-Total-Count vide", { "X-Total-Count": "" }],
    ["X-Total-Count non numérique", { "X-Total-Count": "zero" }],
    ["X-Total-Count: 00", { "X-Total-Count": "00" }],
  ])(
    "texte avec %s → erreur, jamais « aucun layout »",
    async (_quoi, headers) => {
      reponseUsage(CORPS_REEL, headers);
      const erreur = await erreurDe(c().listLayoutsUsingPlaylist(7));
      expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
      expect((erreur as Error).message).toContain(
        "GET /playlist/usage/layouts/{playlistId}",
      );
    },
  );

  it.each([
    ["objet inconnu", '{"foo":"bar"}'],
    ["objet vide", "{}"],
    ["data null", '{"data":null}'],
    ["data nombre", '{"data":0}'],
    ["data objet", '{"data":{"layoutId":3}}'],
    ["texte JSON seul", '"Specified Playlist item is not in use."'],
    ["null", "null"],
    ["nombre", "0"],
    ["corps vide", ""],
  ])(
    "%s avec X-Total-Count: 0 → erreur, jamais « aucun layout »",
    async (_quoi, body) => {
      reponseUsage(body, { "X-Total-Count": "0" });
      expect(await erreurDe(c().listLayoutsUsingPlaylist(7))).toBeInstanceOf(
        XiboUnexpectedResponseError,
      );
    },
  );

  it("formes déjà acceptées : liste et { data: [...] } (avec ou sans en-tête)", async () => {
    reponseUsage('[{"layoutId":3,"layout":"a"}]');
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([
      { layoutId: 3, layout: "a" },
    ]);
    reponseUsage('{"data":[{"layoutId":4}]}', { "X-Total-Count": "1" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([{ layoutId: 4 }]);
    reponseUsage("[]", { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("une ligne sans layoutId reste une erreur", async () => {
    reponseUsage('[{"layout":"a"}]', { "X-Total-Count": "1" });
    expect(await erreurDe(c().listLayoutsUsingPlaylist(7))).toBeInstanceOf(
      XiboUnexpectedResponseError,
    );
  });
});

describe("T17 — Xibo simulé : GET /playlist/usage/layouts/{playlistId}", () => {
  it("playlist utilisée par aucun layout : réponse exacte du vrai Xibo 4.5.6", async () => {
    const playlist = await c().createPlaylist({ name: "Seule" });
    const r = await fetch(
      `${banc.mock.url}/api/playlist/usage/layouts/${playlist.playlistId}`,
      {
        headers: { Authorization: `Bearer ${await jeton()}` },
      },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Total-Count")).toBe("0");
    expect(r.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(await r.text()).toBe(CORPS_REEL);
    expect(PLAYLIST_NOT_IN_USE).toBe("Specified Playlist item is not in use.");
    expect(await c().listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([]);
  });

  it("playlist utilisée : liste des layouts (et X-Total-Count = leur nombre)", async () => {
    const playlist = await c().createPlaylist({ name: "Utilisée" });
    const layout = await c().createFullscreenLayout({
      id: playlist.playlistId,
      type: "playlist",
    });
    const r = await fetch(
      `${banc.mock.url}/api/playlist/usage/layouts/${playlist.playlistId}`,
      {
        headers: { Authorization: `Bearer ${await jeton()}` },
      },
    );
    expect(r.headers.get("X-Total-Count")).toBe("1");
    expect(Array.isArray(await r.json())).toBe(true);
    expect(
      (await c().listLayoutsUsingPlaylist(playlist.playlistId)).map(
        (l) => l.layoutId,
      ),
    ).toEqual([layout.layoutId]);
  });
});

describe("T18 — PUT /display/requestscreenshot/{displayId}", () => {
  it("Xibo simulé : 200, corps exact `[]` (Content-Length 2), comme le vrai Xibo 4.5.6", async () => {
    const r = await fetch(`${banc.mock.url}/api/display/requestscreenshot/1`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${await jeton()}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(r.headers.get("Content-Length")).toBe("2");
    expect(await r.text()).toBe("[]");
  });

  it("client : réponse réelle `[]` → succès ; l'image arrive ensuite", async () => {
    banc.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/1",
      body: "[]",
      contentType: "application/json",
      headers: { "Content-Length": "2" },
      times: 1,
    });
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
    // Sans panne : le simulé répond `[]` et prépare l'image.
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
    await attendre(
      async () =>
        (await c()
          .getScreenshot(1)
          .catch(() => undefined)) !== undefined,
    );
  });

  it.each([
    [404, "Not found"],
    [500, "Erreur"],
  ])("erreur %i : reste une erreur", async (status) => {
    banc.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/1",
      status,
      times: 5,
    });
    await expect(c().requestScreenshot(1)).rejects.toThrow();
  });
});

async function jeton(): Promise<string> {
  const r = await fetch(`${banc.mock.url}/api/authorize/access_token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "exemple",
      client_secret: SECRET_DE_TEST,
    }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}
