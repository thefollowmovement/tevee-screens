// QA T14zc : en-tête X-Total-Count de GET /playlist/usage/layouts/{playlistId}
// (et du rapport « média », même code), contre le Xibo simulé. Espaces et
// tabulations de début et de fin hors valeur ; toute autre valeur garde le
// comportement d'avant : erreur, jamais un faux « aucun layout ».
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboUnexpectedResponseError } from "./errors";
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

const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';

function reponse(path: string, total: string, body = CORPS_REEL) {
  banc.mock.control({
    type: "http",
    path,
    method: "GET",
    status: 200,
    body,
    contentType: "application/json",
    headers: { "X-Total-Count": total },
    // Une seule fois : deux réponses de suite dans un même test.
    times: 1,
  });
}

const PLAYLIST = "/api/playlist/usage/layouts/*";
const MEDIA = "/api/library/usage/layouts/*";

describe("QA T14zc — X-Total-Count : valeurs limites", () => {
  it.each([["\t0 "], [" \t 0"], ["0 \t"], ["\t\t0\t\t"]])("%j → aucun layout", async (total) => {
    reponse(PLAYLIST, total);
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([[""], [" "], ["\t"], ["0,0"], ["0, 0"], ["+0"], ["-0"], ["0.0"], ["0x0"], ["\u00a00"], ["0\u00a0"], ["zéro"]])(
    "%j → erreur (jamais « aucun layout »)",
    async (total) => {
      reponse(PLAYLIST, total);
      await expect(banc.client.listLayoutsUsingPlaylist(604)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    },
  );

  it("en-tête absent → erreur, comme avant", async () => {
    banc.mock.control({
      type: "http",
      path: PLAYLIST,
      method: "GET",
      status: 200,
      body: CORPS_REEL,
      contentType: "application/json",
    });
    await expect(banc.client.listLayoutsUsingPlaylist(604)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("liste de layouts avec « \\t0 » : la liste est rendue (l'en-tête n'est jamais lu pour une liste)", async () => {
    reponse(PLAYLIST, "\t0 ", JSON.stringify([{ layoutId: 289, layout: "Plein écran" }]));
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([{ layoutId: 289, layout: "Plein écran" }]);
  });

  it("« data » qui n'est pas un texte avec « 0 » entouré d'espaces → erreur", async () => {
    reponse(PLAYLIST, " 0 ", '{"data":null}');
    await expect(banc.client.listLayoutsUsingPlaylist(604)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    reponse(PLAYLIST, " 0 ", '{"data":{}}');
    await expect(banc.client.listLayoutsUsingPlaylist(604)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });

  it("rapport « média » (même code) : « \\t0 » → aucun layout, « -0 » → erreur", async () => {
    reponse(MEDIA, "\t0 ", '{"data":"Specified Media item is not in use."}');
    expect(await banc.client.listLayoutsUsingMedia(77)).toEqual([]);
    reponse(MEDIA, "-0", '{"data":"Specified Media item is not in use."}');
    await expect(banc.client.listLayoutsUsingMedia(77)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });
});
