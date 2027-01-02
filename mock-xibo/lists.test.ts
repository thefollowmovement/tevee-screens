// Xibo simulé : lectures ajoutées en T06a (GET /displaygroup, /playlist,
// /layout, /campaign, /schedule) — filtres partiels sur le nom comme le LIKE
// de Xibo, widgets seulement avec embed=widgets, mode strict.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createXiboClient, XIBO_EVENT_TYPE, type XiboClient } from "@/server/xibo";
import { MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

let mock: MockXibo;
let xibo: XiboClient;

beforeAll(async () => {
  mock = await startMockXibo({ collectDelayMs: 20 });
  xibo = createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0 });
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(() => {
  mock.reset();
});

describe("lectures des objets Xibo (mock)", () => {
  it("filtres : nom partiel, id, dossier, écran membre ; widgets seulement avec embed", async () => {
    const dossier = await xibo.createFolder({ text: "tevee-client-x" });
    const groupe = await xibo.createDisplayGroup({ displayGroup: "tevee-ecran-1", folderId: dossier.id });
    await xibo.createDisplayGroup({ displayGroup: "tevee-ecran-10" });
    await xibo.assignDisplaysToGroup(groupe.displayGroupId, [1]);

    const parNom = await xibo.listDisplayGroups({ displayGroup: "tevee-ecran-1" });
    expect(parNom.map((g) => g.displayGroup).sort()).toEqual(["tevee-ecran-1", "tevee-ecran-10"]);
    expect((await xibo.listDisplayGroups({ folderId: dossier.id })).map((g) => g.displayGroupId)).toEqual([
      groupe.displayGroupId,
    ]);
    const avecEcran1 = await xibo.listDisplayGroups({ displayId: 1, isDisplaySpecific: 0 });
    expect(avecEcran1.map((g) => g.displayGroupId)).toEqual([groupe.displayGroupId]);

    const playlist = await xibo.createPlaylist({ name: "tevee-ecran-1", folderId: dossier.id });
    await xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName: "a.png", playlistId: playlist.playlistId });
    const [sans] = await xibo.listPlaylists({ playlistId: playlist.playlistId });
    expect(sans!.widgets).toBeUndefined();
    const [avec] = await xibo.listPlaylists({ name: "ECRAN-1", withWidgets: true });
    expect(avec!.widgets).toHaveLength(1);

    const layout = await xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    // T23 : un layout plein écran est caché de GET /layout (vrai Xibo 4.5.6) ;
    // les filtres sont vérifiés ici sur un layout rendu visible par le test.
    mock.state.hideFullscreenLayouts = false;
    expect((await xibo.listLayouts({ layout: "tevee-ecran" }))[0]).toMatchObject({
      layoutId: layout.layoutId,
      layout: "tevee-ecran-1",
      publishedStatusId: 2,
      folderId: dossier.id,
    });
    expect(await xibo.listLayouts({ campaignId: layout.campaignId, publishedStatusId: 1 })).toEqual([]);
    expect((await xibo.listCampaigns({ campaignId: layout.campaignId }))[0]).toMatchObject({
      campaign: "tevee-ecran-1",
      isLayoutSpecific: 1,
      numberLayouts: 1,
    });

    const evenement = await xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 0,
      dayPartId: 2,
    });
    const liste = await xibo.listScheduleEvents({ displayGroupIds: [groupe.displayGroupId] });
    expect(liste.map((e) => e.eventId)).toEqual([evenement.eventId]);
    expect(liste[0]!.displayGroups).toEqual([{ displayGroupId: groupe.displayGroupId, displayGroup: "tevee-ecran-1" }]);
    expect(await xibo.listScheduleEvents({ displayGroupIds: [1] })).toEqual([]);
  });

  it("mode strict : un filtre inconnu est refusé", async () => {
    const t = await fetch(`${mock.url}/api/authorize/access_token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
    });
    const { access_token } = (await t.json()) as { access_token: string };
    for (const route of ["/playlist", "/displaygroup", "/layout", "/campaign", "/schedule"]) {
      const r = await fetch(`${mock.url}/api${route}?inconnu=1`, { headers: { Authorization: `Bearer ${access_token}` } });
      expect(r.status).toBe(400);
    }
  });
});
