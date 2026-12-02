// T22 : rapports d'utilisation « layouts » (playlist et média) avec les champs
// utiles au worker (campagne propre, état de publication, dossier), et
// suppression d'une playlist. Formes du vrai Xibo à vérifier (docs/xibo-api.md).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XiboNotFoundError, XiboUnexpectedResponseError } from "./errors";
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

/**
 * Octets RÉELS de Xibo 4.5.6 (Mehdi, 2026-12-02) pour GET /playlist/usage/layouts/604
 * (playlist de l'écran test, utilisée par son layout plein écran) ; seuls
 * `folderName` (abrégé) et `previewUrl` (adresse du Xibo et jeton retirés) sont modifiés.
 */
const CORPS_REEL_UTILISEE =
  '[{"layoutId":289,"ownerId":1,"campaignId":64,"parentId":null,"publishedStatusId":1,"publishedStatus":"Published","publishedDate":null,"backgroundImageId":null,"schemaVersion":4,"layout":"tevee-ecran-26c929e4-9adb-4a81-a261-39d8f4f1f2ad","description":null,"backgroundColor":"#000000","createdDt":"2026-12-01 15:29:58","modifiedDt":"2026-12-02 11:13:50","status":1,"retired":0,"backgroundzIndex":0,"width":1920,"height":1080,"orientation":"landscape","displayOrder":null,"duration":25,"statusMessage":null,"enableStat":0,"autoApplyTransitions":0,"code":null,"isLocked":null,"regions":[],"tags":[],"drawers":[],"actions":[],"permissions":[],"campaigns":[],"owner":"xibo_admin","groupsWithPermissions":null,"groupsWithPermissionsList":[],"folderName":"tevee-client-829f9c5c","folderId":2,"permissionsFolderId":1,"campaignType":"playlist","previewUrl":"http://xibo.example.com/preview/layout/preview/289?jwt=retire"}]';

describe("T22 — forme réelle du rapport d'une playlist utilisée (Xibo 4.5.6)", () => {
  it("liste brute + X-Total-Count: 0 malgré la ligne : la ligne est gardée avec nom, campagne, état et dossier", async () => {
    reponse("/api/playlist/usage/layouts/*", CORPS_REEL_UTILISEE, { "X-Total-Count": "0" });
    expect(await c().listLayoutsUsingPlaylist(604)).toEqual([
      { layoutId: 289, layout: "tevee-ecran-26c929e4-9adb-4a81-a261-39d8f4f1f2ad", campaignId: 64, publishedStatusId: 1, folderId: 2 },
    ]);
  });

  it("même forme sans aucun en-tête de total : identique (l'en-tête n'est jamais lu pour une liste)", async () => {
    reponse("/api/playlist/usage/layouts/*", CORPS_REEL_UTILISEE);
    expect((await c().listLayoutsUsingPlaylist(604)).map((l) => l.layoutId)).toEqual([289]);
  });

  it("le Xibo simulé répond la même forme : liste brute d'objets complets et X-Total-Count: 0", async () => {
    const playlist = await c().createPlaylist({ name: "T22 forme" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    banc.mock.clearFaults();
    const rows = await c().listLayoutsUsingPlaylist(playlist.playlistId);
    expect(rows).toEqual([{ layoutId: layout.layoutId, layout: "T22 forme", campaignId: layout.campaignId, publishedStatusId: 2, folderId: 1 }]);
    const reel = (JSON.parse(CORPS_REEL_UTILISEE) as Record<string, unknown>[])[0]!;
    // Mêmes clés que la réponse réelle (sauf previewUrl et les listes de permissions de groupes, non reproduites).
    const t = await fetch(`${banc.mock.url}/api/authorize/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_id=exemple&client_secret=${SECRET_DE_TEST}`,
    });
    const { access_token } = (await t.json()) as { access_token: string };
    const r = await fetch(`${banc.mock.url}/api/playlist/usage/layouts/${playlist.playlistId}`, { headers: { Authorization: `Bearer ${access_token}` } });
    expect(r.headers.get("X-Total-Count")).toBe("0");
    const [ligne] = (await r.json()) as Record<string, unknown>[];
    const absentes = Object.keys(reel).filter((k) => !(k in ligne!));
    for (const k of absentes) expect(["createdDt", "modifiedDt", "groupsWithPermissions", "groupsWithPermissionsList", "previewUrl"]).toContain(k);
    expect(ligne).toMatchObject({ campaignType: "playlist", folderId: 1, regions: [] });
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
