// T22 : tout média s'affiche en PLEIN ÉCRAN (diffusion express, campagnes,
// liste de l'écran). Sur le vrai Xibo 4.5.6, un layout créé par
// `POST /layout/fullscreen` avec `type=media` montre la vidéo « en petit, au
// centre » ; le Xibo simulé reproduit cette différence (zone à la taille du
// média avec `type=media`, pleine page avec `type=playlist`).
// Ici : express (image, vidéo) et campagne (1 et plusieurs designs) → zone
// pleine page ; ménage complet (aucune playlist ni layout orphelin) ; reprise
// après réponse perdue sans doublon ; anciens layouts `type=media` remplacés
// sans couper la diffusion ; isolation entre clients ; liste de l'écran
// inchangée. Les layouts plein écran sont CACHÉS de GET /layout (comme sur le
// vrai Xibo) dans les parcours express et campagne.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import type { MockLayout } from "../../mock-xibo/state";
import { MOCK_MEDIA_SIZE, nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const NOW = new Date("2026-10-01T10:00:00Z");
const PAGE = { width: 1920, height: 1080 };

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const layoutsStarting = (prefix: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(prefix));
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const playlistsStarting = (prefix: string) => [...b.mock.state.playlists.values()].filter((p) => p.name.startsWith(prefix));
const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);
const xiboCampaignsStarting = (prefix: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => c.isLayoutSpecific === 0 && (c.name ?? "").startsWith(prefix));
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const requests = (from: number, method: string, path: RegExp) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === method && path.test(r.path));

/** Une seule zone, qui couvre toute la page 1080p du layout. */
function expectFullPage(layout: MockLayout | undefined) {
  expect(layout).toBeDefined();
  expect(layout!.sourceType).toBe("playlist");
  expect({ width: layout!.width, height: layout!.height }).toEqual(PAGE);
  expect(layout!.regions).toHaveLength(1);
  expect(layout!.regions[0]).toMatchObject({ ...PAGE, top: 0, left: 0 });
}

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Média du client dans Xibo (image 1280×720 par défaut, ou vidéo de `duration` s plus petite que la page). */
async function makeMedia(name: string, clientId: string, kind: "image" | "video" = "image", duration = 10) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: kind,
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: kind === "image" ? "image/png" : "video/mp4",
    bytes: new Uint8Array([1]),
    ...(kind === "video" ? { width: 640, height: 360 } : {}),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: kind,
      sizeBytes: 10,
      mimeType: kind === "image" ? "image/png" : "video/mp4",
      xiboMediaId,
      durationMs: kind === "video" ? duration * 1000 : null,
    })
    .returning();
  return m!;
}

/** Comme le vrai Xibo 4.5.6 : GET /layout ne montre pas les layouts plein écran. */
const hideLayouts = () => {
  b.mock.state.hideFullscreenLayouts = true;
};

describe("Xibo simulé : forme de la zone selon le type de layout plein écran", () => {
  it("type=media → zone à la taille du média, centrée ; type=playlist → pleine page ; zones lues par GET /layout?embed=regions", async () => {
    const m = await makeMedia("Promo", b.ids.A, "video", 12);
    const viaMedia = await b.xibo.createFullscreenLayout({ id: m.xiboMediaId!, type: "media" });
    const playlist = await b.xibo.createPlaylist({ name: "essai" });
    const viaPlaylist = await b.xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    expect(b.mock.state.layouts.get(viaMedia.layoutId)!.regions).toEqual([
      expect.objectContaining({ width: 640, height: 360, top: 360, left: 640 }),
    ]);
    expectFullPage(b.mock.state.layouts.get(viaPlaylist.layoutId));

    // Taille d'un média sans dimensions connues.
    const image = await makeMedia("Affiche", b.ids.A);
    const viaImage = await b.xibo.createFullscreenLayout({ id: image.xiboMediaId!, type: "media" });
    expect(b.mock.state.layouts.get(viaImage.layoutId)!.regions[0]).toMatchObject({
      ...MOCK_MEDIA_SIZE,
      top: (PAGE.height - MOCK_MEDIA_SIZE.height) / 2,
      left: (PAGE.width - MOCK_MEDIA_SIZE.width) / 2,
    });

    // Exposé par l'API (noms du modèle Region du swagger), seulement avec embed=regions.
    // T23 : le mock cache désormais les layouts plein écran par défaut ; ils
    // sont rendus visibles ici le temps de vérifier les zones.
    b.mock.state.hideFullscreenLayouts = false;
    const token = await (
      await fetch(`${b.mock.url}/api/authorize/access_token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: "exemple", client_secret: MOCK_XIBO_CLIENT_SECRET }),
      })
    ).json();
    const get = async (query: string) =>
      (await (await fetch(`${b.mock.url}/api/layout?${query}`, { headers: { Authorization: `Bearer ${token.access_token}` } })).json()) as Record<string, unknown>[];
    const [withRegions] = await get(`layoutId=${viaPlaylist.layoutId}&embed=regions`);
    expect(withRegions!.regions).toEqual([expect.objectContaining({ ...PAGE, top: 0, left: 0, layoutId: viaPlaylist.layoutId })]);
    const [plain] = await get(`layoutId=${viaPlaylist.layoutId}`);
    expect(plain).not.toHaveProperty("regions");

    // Caché de GET /layout quand le mock imite le vrai Xibo 4.5.6.
    hideLayouts();
    expect(await get(`layoutId=${viaPlaylist.layoutId}`)).toEqual([]);
  });
});

describe("T22 — diffusion express en plein écran", () => {
  let s1: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    hideLayouts();
  });

  // Heure réelle (les tâches sont datées par la base) : la fin naturelle est atteinte en décalant l'horloge du worker.
  async function launch(mediaId: string) {
    const now = new Date();
    return createExpressBroadcast(b.ctx.a, { mediaId, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }
  const cancelBroadcast = (id: string) => cancelExpressBroadcast(b.ctx.a, id, { data, now: new Date() });

  async function expectFullscreenExpress(broadcastId: string, xiboMediaId: number, duration: number) {
    const name = expressLayoutName(broadcastId);
    const [playlist, ...otherPlaylists] = playlistsNamed(name);
    expect(otherPlaylists).toEqual([]);
    expect(playlist!.folderId).toBe(folderOf(b.ids.A).id);
    const widgets = widgetsOf(playlist!.playlistId);
    expect(widgets).toHaveLength(1);
    // Durée du média (vidéo = sa durée ; image = durée par défaut de la médiathèque), comme avant.
    expect(widgets[0]).toMatchObject({ mediaIds: [xiboMediaId], duration, useDuration: 0 });
    const [layout, ...otherLayouts] = layoutsNamed(name);
    expect(otherLayouts).toEqual([]);
    expect(layout!.sourceId).toBe(playlist!.playlistId);
    expect(layout!.publishedStatusId).toBe(1);
    expect(layout!.folderId).toBe(folderOf(b.ids.A).id);
    expectFullPage(layout);
    const row = await broadcastRow(broadcastId);
    expect(b.mock.state.events.get(row.xiboEventId!)!.campaignId).toBe(layout!.campaignId);
    expect([...b.mock.state.layouts.values()].filter((l) => l.sourceType === "media")).toEqual([]);
    return { playlist: playlist!, layout: layout! };
  }

  async function expectNothingLeft(broadcastId: string, xiboMediaId: number) {
    const name = expressLayoutName(broadcastId);
    expect(playlistsNamed(name)).toEqual([]);
    expect(layoutsNamed(name)).toEqual([]);
    expect(expressEvents()).toEqual([]);
    expect(await b.xibo.isMediaUsed(xiboMediaId)).toBe(false);
  }

  it("image : playlist dédiée + layout type=playlist, zone pleine page ; annulation → layout ET playlist retirés", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 10);

    const { job: cancel } = await cancelBroadcast(broadcast.id);
    await runAll();
    expect((await job(cancel.id)).status).toBe("succeeded");
    await expectNothingLeft(broadcast.id, m.xiboMediaId!);
  });

  it("vidéo : même construction, durée de la vidéo ; fin naturelle → tout est retiré", async () => {
    const m = await makeMedia("Clip", b.ids.A, "video", 42);
    const { broadcast } = await launch(m.id);
    await runAll();
    await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 42);

    b.shift(2 * HOUR);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect((await broadcastRow(broadcast.id)).status).toBe("ended");
    await expectNothingLeft(broadcast.id, m.xiboMediaId!);
  });

  it("2e passage (aucun changement) : rien n'est recréé, même événement mis à jour", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    const { broadcast } = await launch(m.id);
    await runAll();
    const first = await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 10);
    const eventId = (await broadcastRow(broadcast.id)).xiboEventId;
    const from = b.mock.requests().length;
    await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "system", payload: { broadcastId: broadcast.id, syncRequests: 0 } });
    await runAll();
    const again = await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 10);
    expect(again.layout.layoutId).toBe(first.layout.layoutId);
    expect((await broadcastRow(broadcast.id)).xiboEventId).toBe(eventId);
    expect(requests(from, "POST", /^\/api\/(playlist|layout\/fullscreen|playlist\/library\/assign\/\d+)$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
  });

  it.each([
    ["création de la playlist", "/api/playlist"],
    ["ajout du média", "/api/playlist/library/assign/*"],
    ["création du layout", "/api/layout/fullscreen"],
  ])("reprise après réponse perdue (%s) : aucun doublon, ménage complet ensuite", async (_label, path) => {
    const m = await makeMedia("Promo", b.ids.A);
    b.mock.control({ type: "http", method: "POST", path, network: true, afterHandler: true, times: 1 });
    const { broadcast, job: j } = await launch(m.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 10);
    await cancelBroadcast(broadcast.id);
    await runAll();
    await expectNothingLeft(broadcast.id, m.xiboMediaId!);
  });

  it("ancienne diffusion en cours avec un layout type=media (avant T22) : basculée sur le plein écran sans couper l'événement, ancien layout retiré", async () => {
    const m = await makeMedia("Clip", b.ids.A, "video", 20);
    const { broadcast } = await launch(m.id);
    await runAll();
    const name = expressLayoutName(broadcast.id);
    const row = await broadcastRow(broadcast.id);
    const eventId = row.xiboEventId!;

    // État laissé par l'ancienne version : layout type=media (zone 640×360 au centre),
    // renommé et rangé chez le client, visé par l'événement ; pas de playlist dédiée.
    const legacy = await b.xibo.createFullscreenLayout({ id: m.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    expect(b.mock.state.layouts.get(legacy.layoutId)!.regions[0]).toMatchObject({ width: 640, height: 360, top: 360, left: 640 });
    b.mock.state.events.get(eventId)!.campaignId = legacy.campaignId;
    for (const l of layoutsNamed(name)) if (l.layoutId !== legacy.layoutId) await b.xibo.deleteLayout(l.layoutId);
    for (const p of playlistsNamed(name)) await b.xibo.deletePlaylist(p.playlistId);
    // Renommé après la suppression du nouveau (le simulé refuse deux layouts du même nom).
    await b.xibo.editLayout(legacy.layoutId, { name, folderId: folderOf(b.ids.A).id });
    await b.xibo.publishLayout(legacy.layoutId);
    expect(b.mock.state.events.has(eventId)).toBe(true);

    // Prochain passage (ex. écran repris par une autre diffusion, ou relance).
    const from = b.mock.requests().length;
    await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "system", payload: { broadcastId: broadcast.id, syncRequests: 0 } });
    await runAll();
    const { layout } = await expectFullscreenExpress(broadcast.id, m.xiboMediaId!, 20);
    // Même événement (modifié, jamais retiré) : la diffusion en cours continue.
    expect((await broadcastRow(broadcast.id)).xiboEventId).toBe(eventId);
    expect(b.mock.state.events.get(eventId)!.campaignId).toBe(layout.campaignId);
    expect(requests(from, "DELETE", /^\/api\/schedule\//)).toEqual([]);
    // Retrouvé par le rapport d'utilisation du média (GET /layout le cache) puis supprimé.
    expect(requests(from, "GET", new RegExp(`^/api/library/usage/layouts/${m.xiboMediaId}$`)).length).toBeGreaterThan(0);
    expect(b.mock.state.layouts.has(legacy.layoutId)).toBe(false);
    expect(expressEvents()).toHaveLength(1);
    // T22 tour 2 : l'ancien est renommé « -ancien-<id> » AVANT la création du nouveau (noms uniques dans Xibo).
    const sent = b.mock.requests().slice(from);
    const renamed = sent.findIndex((r) => r.method === "PUT" && r.path === `/api/layout/${legacy.layoutId}`);
    const created = sent.findIndex((r) => r.method === "POST" && r.path === "/api/layout/fullscreen");
    expect(renamed).toBeGreaterThanOrEqual(0);
    expect(renamed).toBeLessThan(created);
  });

  it("ancien layout type=media encore là au retrait (rapport du média en panne) : retrait quand même, l'ancien layout reste signalé au journal", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    const { broadcast } = await launch(m.id);
    await runAll();
    b.mock.control({ type: "http", method: "GET", path: "/api/library/usage/layouts/*", status: 200, body: "<html>", contentType: "text/html" });
    const { job: cancel } = await cancelBroadcast(broadcast.id);
    await runAll();
    expect((await job(cancel.id)).status).toBe("succeeded");
    expect(playlistsNamed(expressLayoutName(broadcast.id))).toEqual([]);
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toEqual([]);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("anciens layouts"))).toBe(true);
  });

  it("isolation : une playlist du même nom chez un autre client (ou hors de son dossier) n'est ni utilisée ni supprimée", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const m = await makeMedia("Promo", b.ids.A);
    const { broadcast } = await launch(m.id);
    // Avant le lancement : des playlists au même nom, dans le dossier de B et à la racine.
    const name = expressLayoutName(broadcast.id);
    const inB = await b.xibo.createPlaylist({ name, folderId: folderOf(b.ids.B).id });
    const inRoot = await b.xibo.createPlaylist({ name });
    await runAll();
    const ours = playlistsNamed(name).filter((p) => p.folderId === folderOf(b.ids.A).id);
    expect(ours).toHaveLength(1);
    expect(ours[0]!.playlistId).not.toBe(inB.playlistId);
    expect(widgetsOf(inB.playlistId)).toEqual([]);
    expect(widgetsOf(inRoot.playlistId)).toEqual([]);
    await cancelBroadcast(broadcast.id);
    await runAll();
    expect(b.mock.state.playlists.has(inB.playlistId)).toBe(true);
    expect(b.mock.state.playlists.has(inRoot.playlistId)).toBe(true);
    expect(playlistsNamed(name).filter((p) => p.folderId === folderOf(b.ids.A).id)).toEqual([]);
    // Et le client B ne voit pas la diffusion de A.
    await expect(data.expressBroadcasts.get(b.ctx.b, broadcast.id)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("T22 — campagnes en plein écran", () => {
  let s1: typeof screens.$inferSelect;
  let s3: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    hideLayouts();
  });

  const form = (mediaIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds: [s1.id, s3.id],
    ...patch,
  });

  /** Chaque design : une playlist dédiée (média seul) et un layout type=playlist pleine page, dans l'ordre. */
  async function expectFullscreenCampaign(campaignId: string, designs: { xiboMediaId: number; duration: number }[]) {
    const row = await campaignRow(campaignId);
    expect(row.xiboLayoutIds).toHaveLength(designs.length);
    expect(b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds).toEqual(row.xiboLayoutIds);
    const prefix = campaignObjectPrefix(campaignId);
    expect(playlistsStarting(prefix)).toHaveLength(designs.length);
    expect(layoutsStarting(prefix)).toHaveLength(designs.length);
    designs.forEach((d, i) => {
      const layout = b.mock.state.layouts.get(row.xiboLayoutIds[i]!)!;
      expectFullPage(layout);
      expect(layout.layout.endsWith(`-${i + 1}`)).toBe(true);
      expect(layout.folderId).toBe(folderOf(b.ids.A).id);
      const playlist = b.mock.state.playlists.get(layout.sourceId)!;
      expect(playlist.name).toBe(layout.layout);
      expect(playlist.folderId).toBe(folderOf(b.ids.A).id);
      expect(widgetsOf(playlist.playlistId)).toEqual([expect.objectContaining({ mediaIds: [d.xiboMediaId], duration: d.duration, useDuration: 0 })]);
    });
    for (const e of [...b.mock.state.events.values()].filter((x) => x.campaignId === row.xiboCampaignId)) {
      expect(e.eventTypeId).toBe(5);
    }
    return row;
  }

  function expectNothingLeft(campaignId: string) {
    const prefix = campaignObjectPrefix(campaignId);
    expect(playlistsStarting(prefix)).toEqual([]);
    expect(layoutsStarting(prefix)).toEqual([]);
    expect(xiboCampaignsStarting(prefix)).toEqual([]);
  }

  it("un design : zone pleine page ; suppression → playlists, layouts et campagne Xibo retirés", async () => {
    const m1 = await makeMedia("Promo café", b.ids.A);
    const { campaign, job: j } = await createCampaign(b.ctx.a, form([m1.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const row = await expectFullscreenCampaign(campaign.id, [{ xiboMediaId: m1.xiboMediaId!, duration: 10 }]);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === row.xiboCampaignId)).toHaveLength(2);

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expectNothingLeft(campaign.id);
    expect(await b.xibo.isMediaUsed(m1.xiboMediaId!)).toBe(false);
  });

  it("plusieurs designs (image + vidéo) : chacun pleine page ; changement de designs → l'ancien contenu est retiré sans orphelin", async () => {
    const m1 = await makeMedia("Promo café", b.ids.A);
    const m2 = await makeMedia("Clip", b.ids.A, "video", 25);
    const m3 = await makeMedia("Menu", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id, m2.id]), { data, now: NOW });
    await runAll();
    const before = await expectFullscreenCampaign(campaign.id, [
      { xiboMediaId: m1.xiboMediaId!, duration: 10 },
      { xiboMediaId: m2.xiboMediaId!, duration: 25 },
    ]);
    const eventIds = [...b.mock.state.events.values()].filter((e) => e.campaignId === before.xiboCampaignId).map((e) => e.eventId).sort();

    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id, m3.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = await expectFullscreenCampaign(campaign.id, [
      { xiboMediaId: m2.xiboMediaId!, duration: 25 },
      { xiboMediaId: m3.xiboMediaId!, duration: 10 },
    ]);
    // Mêmes événements, basculés sur le nouveau contenu.
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === after.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(eventIds);
    for (const id of before.xiboLayoutIds) expect(b.mock.state.layouts.has(id)).toBe(false);
    expect(b.mock.state.campaigns.has(before.xiboCampaignId!)).toBe(false);
    expect(await b.xibo.isMediaUsed(m1.xiboMediaId!)).toBe(false);

    await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expectNothingLeft(campaign.id);
  });

  it("reprise après réponse perdue (création du layout, puis de la playlist) : un seul objet par design", async () => {
    const m1 = await makeMedia("Promo café", b.ids.A);
    const m2 = await makeMedia("Menu", b.ids.A);
    b.mock.control({ type: "http", method: "POST", path: "/api/layout/fullscreen", network: true, afterHandler: true, times: 1 });
    b.mock.control({ type: "http", method: "POST", path: "/api/playlist", network: true, afterHandler: true, times: 1, skip: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form([m1.id, m2.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectFullscreenCampaign(campaign.id, [
      { xiboMediaId: m1.xiboMediaId!, duration: 10 },
      { xiboMediaId: m2.xiboMediaId!, duration: 10 },
    ]);
  });

  it("ancienne campagne en layouts type=media (avant T22) : remplacée par le plein écran, mêmes événements, ancien contenu retiré", async () => {
    const m1 = await makeMedia("Promo café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id]), { data, now: NOW });
    await runAll();
    const current = await campaignRow(campaign.id);
    const eventIds = [...b.mock.state.events.values()].filter((e) => e.campaignId === current.xiboCampaignId).map((e) => e.eventId).sort();

    // État laissé par l'ancienne version (nom d'avant T22, clé sans forme).
    const prefix = campaignObjectPrefix(campaign.id);
    const legacyBase = `${prefix}0123456789`;
    const folderId = folderOf(b.ids.A).id;
    const legacyLayout = await b.xibo.createFullscreenLayout({ id: m1.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(legacyLayout.layoutId, { name: `${legacyBase}-1`, folderId });
    await b.xibo.publishLayout(legacyLayout.layoutId);
    const legacyCampaign = await b.xibo.createCampaign({ name: legacyBase, folderId, layoutIds: [legacyLayout.layoutId] });
    for (const id of eventIds) b.mock.state.events.get(id)!.campaignId = legacyCampaign.campaignId;
    await b.xibo.deleteCampaign(current.xiboCampaignId!);
    for (const id of current.xiboLayoutIds) await b.xibo.deleteLayout(id);
    for (const p of playlistsStarting(prefix)) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacyCampaign.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(m1.xiboMediaId) })
      .where(eq(campaigns.id, campaign.id));

    const from = b.mock.requests().length;
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m1.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = await expectFullscreenCampaign(campaign.id, [{ xiboMediaId: m1.xiboMediaId!, duration: 10 }]);
    expect(after.xiboContentKey).toBe(`playlist:${m1.xiboMediaId}`);
    // Les MÊMES événements (modifiés par PUT, jamais retirés) visent le nouveau contenu.
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === after.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(eventIds);
    expect(requests(from, "DELETE", /^\/api\/schedule\//)).toEqual([]);
    // Ancien contenu retiré (layout connu par la base : GET /layout le cache).
    expect(b.mock.state.layouts.has(legacyLayout.layoutId)).toBe(false);
    expect(b.mock.state.campaigns.has(legacyCampaign.campaignId)).toBe(false);
    expect([...b.mock.state.layouts.values()].filter((l) => l.sourceType === "media")).toEqual([]);
  });

  it("isolation : une playlist au préfixe de la campagne chez un autre client n'est jamais supprimée", async () => {
    await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const m1 = await makeMedia("Promo café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id]), { data, now: NOW });
    const prefix = campaignObjectPrefix(campaign.id);
    const inB = await b.xibo.createPlaylist({ name: `${prefix}zzz-1`, folderId: folderOf(b.ids.B).id });
    await runAll();
    await expect(data.campaigns.get(b.ctx.b, campaign.id)).rejects.toBeInstanceOf(NotFoundError);
    await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expect(b.mock.state.playlists.has(inB.playlistId)).toBe(true);
    expect(playlistsStarting(prefix).filter((p) => p.folderId === folderOf(b.ids.A).id)).toEqual([]);
  });
});

describe("T22 — non-régression : liste de l'écran", () => {
  it("le layout de l'écran diffuse sa playlist dédiée en pleine page", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const layout = b.mock.state.layouts.get(s1.xiboLayoutId!);
    expectFullPage(layout);
    expect(layout!.sourceId).toBe(s1.xiboPlaylistId);
  });
});
