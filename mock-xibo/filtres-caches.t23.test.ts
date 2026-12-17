// T23 : le Xibo simulé reproduit deux constats du vrai Xibo 4.5.6 (Mehdi) :
// 1. GET /layout ne renvoie JAMAIS un layout créé par POST /layout/fullscreen,
//    quel que soit le filtre (layoutId, nom, campagne, dossier…) ;
// 2. GET /schedule ignore le filtre `eventId` (absent du swagger) et renvoie
//    tous les événements du CMS, y compris ceux des autres clients.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createXiboClient, XIBO_EVENT_TYPE, type XiboClient, type XiboLayoutFilter } from "@/server/xibo";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo;
let xibo: XiboClient;
let token: string;

beforeAll(async () => {
  mock = await startMockXibo({ collectDelayMs: 20 });
  xibo = createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0 });
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(async () => {
  mock.reset();
  // Requêtes brutes : jeton demandé après la remise à zéro (qui oublie les jetons).
  const t = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
  });
  token = ((await t.json()) as { access_token: string }).access_token;
});

const get = (route: string) => fetch(`${mock.url}/api${route}`, { headers: { Authorization: `Bearer ${token}` } });

async function layoutPleinEcran(nom: string) {
  const dossier = await xibo.createFolder({ text: `tevee-client-${nom}` });
  const playlist = await xibo.createPlaylist({ name: nom, folderId: dossier.id });
  const layout = await xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
  return { dossier, playlist, layout };
}

describe("T23 — GET /layout cache les layouts plein écran", () => {
  it("jamais renvoyé, quel que soit le filtre ; brouillon comme publié", async () => {
    const { dossier, playlist, layout } = await layoutPleinEcran("tevee-ecran-1");
    const filtres: XiboLayoutFilter[] = [
      {},
      { layoutId: layout.layoutId },
      { layout: "tevee-ecran-1" },
      { campaignId: layout.campaignId },
      { folderId: dossier.id },
      { publishedStatusId: 2 },
    ];
    for (const f of filtres) expect(await xibo.listLayouts(f)).toEqual([]);
    await xibo.publishLayout(layout.layoutId);
    for (const f of filtres) expect(await xibo.listLayouts(f)).toEqual([]);
    // Réponse brute aussi (pas un filtrage du client).
    expect(await (await get(`/layout?layoutId=${layout.layoutId}`)).json()).toEqual([]);
    // Mais le layout existe : rapport d'utilisation de la playlist et relecture par identifiant.
    expect((await xibo.listLayoutsUsingPlaylist(playlist.playlistId)).map((l) => l.layoutId)).toEqual([layout.layoutId]);
    expect(await xibo.isLayoutPresent(layout.layoutId)).toBe(true);
  });

  it("layout `type=media` aussi caché ; GET /layout/status : 404 une fois supprimé", async () => {
    const media = await xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName: "a.png" });
    const layout = await xibo.createFullscreenLayout({ id: media.mediaId, type: "media" });
    expect(await xibo.listLayouts({ layoutId: layout.layoutId })).toEqual([]);
    expect((await get(`/layout/status/${layout.layoutId}`)).status).toBe(200);
    await xibo.deleteLayout(layout.layoutId);
    expect((await get(`/layout/status/${layout.layoutId}`)).status).toBe(404);
    expect(await xibo.isLayoutPresent(layout.layoutId)).toBe(false);
  });

  it("pilotage de test : `hideFullscreenLayouts = false` rend les layouts visibles (filtres inchangés)", async () => {
    const { layout } = await layoutPleinEcran("tevee-ecran-2");
    mock.state.hideFullscreenLayouts = false;
    expect((await xibo.listLayouts({ layoutId: layout.layoutId })).map((l) => l.layoutId)).toEqual([layout.layoutId]);
    expect(await xibo.listLayouts({ layoutId: layout.layoutId + 1 })).toEqual([]);
  });
});

describe("T23 — GET /schedule ignore `eventId`", () => {
  it("le filtre `eventId` est accepté (mode strict) mais ignoré : tous les événements du CMS", async () => {
    const a = await layoutPleinEcran("tevee-ecran-a");
    const b = await layoutPleinEcran("tevee-ecran-b");
    const groupeA = await xibo.createDisplayGroup({ displayGroup: "tevee-ecran-a" });
    const groupeB = await xibo.createDisplayGroup({ displayGroup: "tevee-ecran-b" });
    const evA = await xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: a.layout.campaignId,
      displayGroupIds: [groupeA.displayGroupId],
      isPriority: 0,
      dayPartId: 2,
    });
    const evB = await xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: b.layout.campaignId,
      displayGroupIds: [groupeB.displayGroupId],
      isPriority: 0,
      dayPartId: 2,
    });
    const r = await get(`/schedule?eventId=${evA.eventId}`);
    expect(r.status).toBe(200);
    const ids = ((await r.json()) as { eventId: number }[]).map((e) => e.eventId).sort();
    expect(ids).toEqual([evA.eventId, evB.eventId].sort());
    // Les autres filtres restent appliqués.
    expect((await xibo.listScheduleEvents({ campaignId: a.layout.campaignId })).map((e) => e.eventId)).toEqual([evA.eventId]);
    expect((await xibo.listScheduleEvents({ displayGroupIds: [groupeB.displayGroupId] })).map((e) => e.eventId)).toEqual([
      evB.eventId,
    ]);
    // Pilotage de test (pire cas) : tous les filtres ignorés.
    mock.state.scheduleFiltersIgnored = true;
    expect((await xibo.listScheduleEvents({ campaignId: a.layout.campaignId })).map((e) => e.eventId).sort()).toEqual(
      [evA.eventId, evB.eventId].sort(),
    );
  });

  it("un autre paramètre inconnu reste refusé (mode strict)", async () => {
    expect((await get("/schedule?inconnu=1")).status).toBe(400);
  });
});
