// QA T17 / T18 : cas limites autour des réponses réelles du Xibo 4.5.6.
// - GET /playlist/usage/layouts/{playlistId} : `{"data":"<texte>"}` + `X-Total-Count: 0`
//   → « aucun layout » ; toute autre forme inconnue → erreur.
// - PUT /display/requestscreenshot/{displayId} : 2xx avec `[]`, objet ou vide → succès ;
//   4xx/5xx → erreur typée.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  XiboError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
} from "./errors";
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
const USAGE = "/api/playlist/usage/layouts/7";
const SCREENSHOT = "/api/display/requestscreenshot/1";
const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';

function reponse(
  method: "GET" | "PUT",
  path: string,
  body: string,
  headers: Record<string, string> = {},
  contentType = "application/json",
  status = 200,
) {
  banc.mock.control({
    type: "http",
    method,
    path,
    status,
    body,
    contentType,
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

describe("QA T17 — en-tête X-Total-Count : variantes", () => {
  it("en-tête en minuscules (x-total-count: 0) → aucun layout (casse ignorée)", async () => {
    reponse("GET", USAGE, CORPS_REEL, { "x-total-count": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("en-tête en majuscules (X-TOTAL-COUNT: 0) → aucun layout", async () => {
    reponse("GET", USAGE, CORPS_REEL, { "X-TOTAL-COUNT": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("valeur entourée d'espaces (« 0 » avec tabulation / espaces) → aucun layout", async () => {
    reponse("GET", USAGE, CORPS_REEL, { "X-Total-Count": " \t0 " });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it.each([
    ["dupliqué « 0, 0 » (deux en-têtes fusionnés par fetch)", "0, 0"],
    ["« 0,1 »", "0,1"],
    ["« -0 »", "-0"],
    ["« 0.0 »", "0.0"],
    ["« +0 »", "+0"],
    ["« 0x0 »", "0x0"],
    ["« 0 layouts »", "0 layouts"],
  ])(
    "valeur %s → erreur (critère strict), jamais « aucun layout »",
    async (_quoi, valeur) => {
      reponse("GET", USAGE, CORPS_REEL, { "X-Total-Count": valeur });
      const erreur = await erreurDe(c().listLayoutsUsingPlaylist(7));
      expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
      expect((erreur as Error).message).toContain(
        "GET /playlist/usage/layouts/{playlistId}",
      );
    },
  );
});

describe("QA T17 — formes du corps", () => {
  it("`data` chaîne vide + X-Total-Count: 0 → aucun layout (le texte n'est pas comparé)", async () => {
    reponse("GET", USAGE, '{"data":""}', { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("champs en plus à côté de `data` (texte) + X-Total-Count: 0 → aucun layout", async () => {
    reponse(
      "GET",
      USAGE,
      '{"data":"Specified Playlist item is not in use.","success":true}',
      { "X-Total-Count": "0" },
    );
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("liste NON vide malgré X-Total-Count: 0 → la liste l'emporte (aucun layout perdu)", async () => {
    reponse("GET", USAGE, '[{"layoutId":11,"layout":"x"},{"layoutId":12}]', {
      "X-Total-Count": "0",
    });
    expect(
      (await c().listLayoutsUsingPlaylist(7)).map((l) => l.layoutId),
    ).toEqual([11, 12]);
  });

  it("{ data: [...] } NON vide malgré X-Total-Count: 0 → la liste l'emporte", async () => {
    reponse("GET", USAGE, '{"data":[{"layoutId":13}]}', {
      "X-Total-Count": "0",
    });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([{ layoutId: 13 }]);
  });

  it.each([
    ["liste de textes", '["Specified Playlist item is not in use."]'],
    [
      "data liste de textes",
      '{"data":["Specified Playlist item is not in use."]}',
    ],
    ["data booléen", '{"data":false}'],
    [
      "Data avec majuscule",
      '{"Data":"Specified Playlist item is not in use."}',
    ],
    [
      "message au lieu de data",
      '{"message":"Specified Playlist item is not in use."}',
    ],
    ["layoutId texte", '[{"layoutId":"3"}]'],
    ["layoutId décimal", '[{"layoutId":3.5}]'],
  ])("%s + X-Total-Count: 0 → erreur", async (_quoi, body) => {
    reponse("GET", USAGE, body, { "X-Total-Count": "0" });
    expect(await erreurDe(c().listLayoutsUsingPlaylist(7))).toBeInstanceOf(
      XiboUnexpectedResponseError,
    );
  });

  it("page HTML (200, text/html) + X-Total-Count: 0 → erreur lisible, jamais « aucun layout »", async () => {
    reponse(
      "GET",
      USAGE,
      "<html><body>Login</body></html>",
      { "X-Total-Count": "0" },
      "text/html",
    );
    expect(await erreurDe(c().listLayoutsUsingPlaylist(7))).toBeInstanceOf(
      XiboUnexpectedResponseError,
    );
  });

  it("réponse réelle avec Content-Type texte (text/html) → aucun layout (le type n'est pas exigé)", async () => {
    reponse(
      "GET",
      USAGE,
      CORPS_REEL,
      { "X-Total-Count": "0" },
      "text/html; charset=UTF-8",
    );
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
  });
});

describe("QA T17 — pannes autour de la réponse réelle", () => {
  it("token expiré (401) puis nouveau token : réponse « non utilisée » du simulé lue après le renouvellement → aucun layout", async () => {
    const playlist = await c().createPlaylist({ name: "QA usage 401" });
    const tokensAvant = banc.tokenCalls();
    const chemin = `/api/playlist/usage/layouts/${playlist.playlistId}`;
    const appelsAvant = banc.calls(chemin, "GET");
    banc.mock.control({ type: "expireTokens" });
    expect(await c().listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([]);
    expect(banc.tokenCalls()).toBe(tokensAvant + 1);
    expect(banc.calls(chemin, "GET")).toBe(appelsAvant + 2);
  });

  it("401 injecté une fois, puis réponse réelle → aucun layout, un nouveau token demandé", async () => {
    await c().listDayParts();
    const tokensAvant = banc.tokenCalls();
    banc.mock.control({
      type: "http",
      method: "GET",
      path: USAGE,
      status: 401,
      times: 1,
    });
    reponse("GET", USAGE, CORPS_REEL, { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(7)).toEqual([]);
    expect(banc.tokenCalls()).toBe(tokensAvant + 1);
  });

  it("401 qui porte X-Total-Count: 0 et le texte, sans nouveau token valide → erreur, jamais « aucun layout »", async () => {
    banc.mock.control({
      type: "http",
      method: "GET",
      path: USAGE,
      status: 401,
      body: CORPS_REEL,
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
      times: 5,
    });
    await expect(c().listLayoutsUsingPlaylist(7)).rejects.toBeInstanceOf(
      XiboError,
    );
  });

  it("500 avec le texte et X-Total-Count: 0 → erreur (jamais « aucun layout »)", async () => {
    reponse(
      "GET",
      USAGE,
      CORPS_REEL,
      { "X-Total-Count": "0" },
      "application/json",
      500,
    );
    await expect(c().listLayoutsUsingPlaylist(7)).rejects.toBeInstanceOf(
      XiboError,
    );
  });

  it("500 puis réponse réelle (client avec 1 nouvel essai) → aucun layout", async () => {
    const client = banc.nouveauClient({ retries: 1 });
    banc.mock.control({
      type: "http",
      method: "GET",
      path: USAGE,
      status: 500,
      times: 1,
    });
    banc.mock.control({
      type: "http",
      method: "GET",
      path: USAGE,
      status: 200,
      body: CORPS_REEL,
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
      times: 1,
    });
    expect(await client.listLayoutsUsingPlaylist(7)).toEqual([]);
  });

  it("Xibo trop lent (délai dépassé) → XiboUnavailableError", async () => {
    const client = banc.nouveauClient({ timeoutMs: 100 });
    banc.mock.control({
      type: "http",
      method: "GET",
      path: USAGE,
      delayMs: 400,
      times: 1,
    });
    await expect(client.listLayoutsUsingPlaylist(7)).rejects.toBeInstanceOf(
      XiboUnavailableError,
    );
  });

  it("playlist inexistante dans le simulé → 404 typé, pas « aucun layout »", async () => {
    await expect(c().listLayoutsUsingPlaylist(999_999)).rejects.toBeInstanceOf(
      XiboNotFoundError,
    );
  });
});

describe("QA T18 — PUT /display/requestscreenshot : formes de réponse", () => {
  it.each([
    ["`[]` en text/html", "[]", "text/html"],
    ["`[]` en text/plain", "[]", "text/plain"],
    ["`[ ]` avec espaces et saut de ligne", " [ ]\n", "application/json"],
    ["`[]` précédé d'un BOM", "﻿[]", "application/json"],
    ["objet vide `{}`", "{}", "application/json"],
    [
      "objet écran",
      '{"displayId":1,"screenShotRequested":1}',
      "application/json",
    ],
    ["corps vide", "", "application/json"],
  ])("%s → succès", async (_quoi, body, type) => {
    reponse("PUT", SCREENSHOT, body, {}, type);
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
  });

  it("204 sans corps → succès", async () => {
    reponse("PUT", SCREENSHOT, "", {}, "application/json", 204);
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
  });

  it.each([
    ["liste non vide `[1]`", "[1]"],
    ["liste de textes", '["ok"]'],
    ["null", "null"],
    ["texte JSON", '"ok"'],
    ["booléen", "true"],
    ["nombre", "0"],
    ["page HTML", "<html><body>Login</body></html>"],
  ])("%s (200) → erreur", async (_quoi, body) => {
    reponse("PUT", SCREENSHOT, body);
    const erreur = await erreurDe(c().requestScreenshot(1));
    expect(erreur).toBeInstanceOf(XiboUnexpectedResponseError);
    expect((erreur as Error).message).toContain(
      "PUT /display/requestscreenshot/{displayId}",
    );
  });

  it.each([400, 403, 404, 409, 422, 500, 502, 503])(
    "%i avec corps `[]` → erreur typée (jamais succès)",
    async (status) => {
      banc.mock.control({
        type: "http",
        method: "PUT",
        path: SCREENSHOT,
        status,
        body: "[]",
        contentType: "application/json",
        times: 5,
      });
      await expect(c().requestScreenshot(1)).rejects.toBeInstanceOf(XiboError);
    },
  );

  it("écran inexistant dans le simulé → XiboNotFoundError", async () => {
    await expect(c().requestScreenshot(424242)).rejects.toBeInstanceOf(
      XiboNotFoundError,
    );
  });

  it("redirection (302) → XiboRedirectError, pas un succès", async () => {
    banc.mock.control({
      type: "http",
      method: "PUT",
      path: SCREENSHOT,
      status: 302,
      body: "",
      headers: { Location: "http://127.0.0.1:1/login" },
      times: 1,
    });
    await expect(c().requestScreenshot(1)).rejects.toBeInstanceOf(
      XiboRedirectError,
    );
  });

  it("token expiré (401) puis nouveau token → `[]` → succès, la demande est bien envoyée deux fois", async () => {
    await c().listDayParts();
    const avant = banc.calls(SCREENSHOT, "PUT");
    banc.mock.control({ type: "expireTokens" });
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
    expect(banc.calls(SCREENSHOT, "PUT")).toBe(avant + 2);
  });

  it("500 puis `[]` (client avec 1 nouvel essai, PUT rejouable) → succès", async () => {
    const client = banc.nouveauClient({ retries: 1 });
    banc.mock.control({
      type: "http",
      method: "PUT",
      path: SCREENSHOT,
      status: 500,
      times: 1,
    });
    await expect(client.requestScreenshot(1)).resolves.toBeUndefined();
  });

  it("délai dépassé → XiboUnavailableError", async () => {
    const client = banc.nouveauClient({ timeoutMs: 100 });
    banc.mock.control({
      type: "http",
      method: "PUT",
      path: SCREENSHOT,
      delayMs: 400,
      times: 1,
    });
    await expect(client.requestScreenshot(1)).rejects.toBeInstanceOf(
      XiboUnavailableError,
    );
  });
});
