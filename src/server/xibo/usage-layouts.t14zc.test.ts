// T14zc : en-tête X-Total-Count de GET /playlist/usage/layouts/{playlistId}
// (« playlist non utilisée »). La valeur est comparée à « 0 » sans les
// espaces et tabulations de début et de fin (RFC 9110 : hors valeur) ; toute
// autre valeur garde le comportement d'avant (erreur, jamais « aucun layout »).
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

function reponse(total: string) {
  banc.mock.control({
    type: "http",
    path: "/api/playlist/usage/layouts/*",
    method: "GET",
    status: 200,
    body: CORPS_REEL,
    contentType: "application/json",
    headers: { "X-Total-Count": total },
  });
}

describe("T14zc — X-Total-Count : espaces et tabulations hors valeur", () => {
  it.each([["0"], [" 0"], ["0 "], ["0\t"], ["\t0"], [" \t0 \t "]])("« %j » → aucun layout", async (total) => {
    reponse(total);
    expect(await banc.client.listLayoutsUsingPlaylist(604)).toEqual([]);
  });

  it.each([["00"], ["0 0"], ["1"], [" 1 "], ["O"]])("« %j » → erreur, comme avant (jamais « aucun layout »)", async (total) => {
    reponse(total);
    await expect(banc.client.listLayoutsUsingPlaylist(604)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });
});
