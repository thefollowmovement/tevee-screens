// T27 : Xibo simulé — lecture des layouts d'une campagne (GET /campaign,
// embed=layouts) et remplacement de la liste (PUT /campaign/{campaignId},
// manageLayouts=1), mêmes noms de paramètres que le swagger.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createXiboClient, type XiboClient } from "@/server/xibo";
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
  const t = await fetch(`${mock.url}/api/authorize/access_token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
  });
  token = ((await t.json()) as { access_token: string }).access_token;
});

const put = (route: string, body: URLSearchParams) =>
  fetch(`${mock.url}/api${route}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
const get = (route: string) => fetch(`${mock.url}/api${route}`, { headers: { Authorization: `Bearer ${token}` } });

async function troisLayouts() {
  const dossier = await xibo.createFolder({ text: "tevee-client-t27" });
  const layouts = [];
  for (const nom of ["un", "deux", "trois"]) {
    const playlist = await xibo.createPlaylist({ name: nom, folderId: dossier.id });
    layouts.push((await xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" })).layoutId);
  }
  const campagne = await xibo.createCampaign({ name: "tevee-campagne-t27", folderId: dossier.id, layoutIds: layouts });
  return { dossier, layouts, campagne };
}

describe("Xibo simulé — layouts d'une campagne (T27)", () => {
  it("embed=layouts : layouts dans l'ordre avec displayOrder ; sans embed, pas de `layouts`", async () => {
    const { layouts, campagne } = await troisLayouts();
    const avec = (await (await get(`/campaign?campaignId=${campagne.campaignId}&embed=layouts`)).json()) as {
      layouts: { layoutId: number; displayOrder: number }[];
      numberLayouts: number;
    }[];
    expect(avec[0]!.layouts.map((l) => [l.layoutId, l.displayOrder])).toEqual(layouts.map((id, i) => [id, i + 1]));
    expect(avec[0]!.numberLayouts).toBe(3);
    const sans = (await (await get(`/campaign?campaignId=${campagne.campaignId}`)).json()) as Record<string, unknown>[];
    expect(sans[0]).not.toHaveProperty("layouts");
    expect(await xibo.getCampaignLayoutIds(campagne.campaignId)).toEqual(layouts);
  });

  it("PUT avec manageLayouts=1 remplace la liste (ordre, doublons) ; sans, la liste est gardée", async () => {
    const { dossier, layouts, campagne } = await troisLayouts();
    const [a, , c] = layouts as [number, number, number];
    await xibo.setCampaignLayouts(campagne.campaignId, { name: "tevee-campagne-t27", folderId: dossier.id, layoutIds: [c, a, a] });
    expect(await xibo.getCampaignLayoutIds(campagne.campaignId)).toEqual([c, a, a]);
    const r = await put(`/campaign/${campagne.campaignId}`, new URLSearchParams({ name: "renommée" }));
    expect(r.status).toBe(200);
    expect(mock.state.campaigns.get(campagne.campaignId)!.name).toBe("renommée");
    expect(await xibo.getCampaignLayoutIds(campagne.campaignId)).toEqual([c, a, a]);
    // La suppression d'un layout le retire toujours de la campagne.
    await xibo.deleteLayout(a);
    expect(await xibo.getCampaignLayoutIds(campagne.campaignId)).toEqual([c]);
  });

  it("PUT : nom obligatoire, layout inconnu → 404, campagne propre à un layout refusée, paramètre inconnu refusé", async () => {
    const { layouts, campagne } = await troisLayouts();
    expect((await put(`/campaign/${campagne.campaignId}`, new URLSearchParams({ manageLayouts: "1" }))).status).toBe(422);
    const inconnu = new URLSearchParams([["name", "x"], ["manageLayouts", "1"], ["layoutIds[]", "999999"]]);
    expect((await put(`/campaign/${campagne.campaignId}`, inconnu)).status).toBe(404);
    expect(mock.state.campaigns.get(campagne.campaignId)!.layoutIds).toEqual(layouts);
    const propre = mock.state.layouts.get(layouts[0]!)!.campaignId;
    expect((await put(`/campaign/${propre}`, new URLSearchParams({ name: "x" }))).status).toBe(422);
    expect((await put(`/campaign/${campagne.campaignId}`, new URLSearchParams({ name: "x", layoutId: "1" }))).status).toBe(400);
  });
});
