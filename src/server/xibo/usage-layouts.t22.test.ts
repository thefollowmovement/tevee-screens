// T22 : rapports d'utilisation « layouts » (playlist et média) avec les champs
// utiles au worker (campagne propre, état de publication, dossier), et
// suppression d'une playlist. Formes du vrai Xibo à vérifier (docs/xibo-api.md).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboNotFoundError, XiboUnexpectedResponseError } from "./errors";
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

function reponse(path: string, body: string, headers: Record<string, string> = {}) {
  banc.mock.control({ type: "http", path, method: "GET", status: 200, body, contentType: "application/json", headers });
}

async function mediaDeTest() {
  const png = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
    (ch) => ch.charCodeAt(0),
  );
  return c().uploadMedia({ file: new Blob([png], { type: "image/png" }), fileName: "t22.png", name: "T22" });
}

describe("T22 — rapports d'utilisation « layouts »", () => {
  it("playlist utilisée : layoutId, campagne propre, état de publication et dossier", async () => {
    const playlist = await c().createPlaylist({ name: "T22" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    expect(await c().listLayoutsUsingPlaylist(playlist.playlistId)).toEqual([
      { layoutId: layout.layoutId, layout: "T22", campaignId: layout.campaignId, publishedStatusId: 2, folderId: 1 },
    ]);
  });

  it("média : layouts type=media et layouts d'une playlist qui le contient ; non utilisé → liste vide", async () => {
    const media = await mediaDeTest();
    expect(await c().listLayoutsUsingMedia(media.mediaId)).toEqual([]);
    const direct = await c().createFullscreenLayout({ id: media.mediaId, type: "media" });
    const playlist = await c().createPlaylist({ name: "T22" });
    await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId] });
    const viaPlaylist = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    expect((await c().listLayoutsUsingMedia(media.mediaId)).map((l) => l.layoutId).sort()).toEqual(
      [direct.layoutId, viaPlaylist.layoutId].sort(),
    );
  });

  it("champs facultatifs absents ou invalides : seuls layoutId (et les entiers valides) sont gardés", async () => {
    reponse(
      "/api/library/usage/layouts/*",
      JSON.stringify([
        { layoutId: 7 },
        { layoutId: 8, layout: 3, campaignId: "12", publishedStatusId: 0, folderId: null },
        { layoutId: 9, campaignId: true, publishedStatusId: "1", folderId: 1.5 },
      ]),
      { "X-Total-Count": "3" },
    );
    expect(await c().listLayoutsUsingMedia(1)).toEqual([
      { layoutId: 7 },
      { layoutId: 8, campaignId: 12 },
      { layoutId: 9, publishedStatusId: 1 },
    ]);
  });

  it("forme { data: [...] } acceptée ; forme inconnue ou ligne sans layoutId → erreur (jamais « aucun layout »)", async () => {
    reponse("/api/library/usage/layouts/*", JSON.stringify({ data: [{ layoutId: 4, campaignId: 5 }] }), { "X-Total-Count": "1" });
    expect(await c().listLayoutsUsingMedia(1)).toEqual([{ layoutId: 4, campaignId: 5 }]);
    banc.mock.clearFaults();
    reponse("/api/library/usage/layouts/*", JSON.stringify({ data: "Specified Media item is not in use." }), { "X-Total-Count": "2" });
    await expect(c().listLayoutsUsingMedia(1)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    banc.mock.clearFaults();
    reponse("/api/library/usage/layouts/*", JSON.stringify([{ campaignId: 5 }]), { "X-Total-Count": "1" });
    await expect(c().listLayoutsUsingMedia(1)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
  });
});

describe("T22 — DELETE /playlist/{playlistId}", () => {
  it("supprime la playlist et ses widgets ; inconnue → 404", async () => {
    const media = await mediaDeTest();
    const playlist = await c().createPlaylist({ name: "T22" });
    await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId] });
    expect(await c().isMediaUsed(media.mediaId)).toBe(true);
    await c().deletePlaylist(playlist.playlistId);
    expect(await c().listPlaylists({ playlistId: playlist.playlistId })).toEqual([]);
    expect(await c().isMediaUsed(media.mediaId)).toBe(false);
    await expect(c().deletePlaylist(playlist.playlistId)).rejects.toBeInstanceOf(XiboNotFoundError);
  });
});
