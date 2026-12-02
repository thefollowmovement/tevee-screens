// QA T22 : cas limites du plein écran (diffusions express et campagnes
// construites en playlist dédiée + layout `type=playlist`), rejoués contre le
// Xibo simulé avec les layouts plein écran CACHÉS de GET /layout (comme le
// vrai Xibo 4.5.6).
// - express : image puis vidéo sur le même écran (« la plus récente
//   remplace »), reprise partielle d'écrans, arrêt, fin naturelle, « Jusqu'à
//   la fermeture » sur deux restaurants ; aucun orphelin après chaque parcours ;
// - campagnes : 3 designs dans l'ordre, ordre changé, même média deux fois,
//   pause / reprise, suppression ; l'écran a TOUJOURS un passage prévu qui
//   diffuse un contenu complet pendant la bascule (vérifié après chaque
//   écriture envoyée à Xibo) ;
// - migration : diffusion express et campagne « à l'ancienne » (`type=media`)
//   du même client, en même temps ;
// - rapport GET /playlist/usage/layouts dans des formes variées ;
// - isolation (tâches forgées, homonymes chez B) ;
// - T20 : média en conversion pendant la construction de la playlist.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockLayout } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast, createExpressUntilClosing } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, type XiboClient } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, mediaConversionRecheckMs: 1 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;
const PAGE = { width: 1920, height: 1080 };
const CAMPAIGN_NOW = new Date("2026-10-01T10:00:00Z");

type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const playlistsStarting = (prefix: string) => [...b.mock.state.playlists.values()].filter((p) => p.name.startsWith(prefix));
const layoutsStarting = (prefix: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(prefix));
const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);
const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const requests = (from: number, method: string, path: RegExp) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === method && path.test(r.path));
const clockAt = (at: Date) => b.shift(at.getTime() - Date.now());

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Relance la synchro d'une diffusion (ex. écran repris, relance par l'équipe). */
async function resyncExpress(broadcastId: string, clientId = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_express", clientId, createdByRole: "system", payload: { broadcastId, syncRequests: 0 } })
    .returning();
  return j!;
}

async function prepare(screenId: string, clientId: string, name: string, restaurantId?: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
    ...(restaurantId ? { restaurantId } : {}),
  });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId: string, kind: "image" | "video" = "image", duration = 10): Promise<Media> {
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

const hideLayouts = () => {
  b.mock.state.hideFullscreenLayouts = true;
};

function expectFullPage(layout: MockLayout | undefined) {
  expect(layout).toBeDefined();
  expect(layout!.sourceType).toBe("playlist");
  expect(layout!.regions).toHaveLength(1);
  expect(layout!.regions[0]).toMatchObject({ ...PAGE, top: 0, left: 0 });
}

/** Diffusion express en place : une playlist (média seul), un layout pleine page publié, l'événement le vise. */
async function expectExpress(broadcastId: string, xiboMediaId: number, displayGroupIds: number[]) {
  const name = expressLayoutName(broadcastId);
  const pls = playlistsNamed(name);
  expect(pls, `une seule playlist ${name}`).toHaveLength(1);
  expect(pls[0]!.folderId).toBe(folderOf(b.ids.A).id);
  expect(widgetsOf(pls[0]!.playlistId).map((w) => w.mediaIds)).toEqual([[xiboMediaId]]);
  const lays = layoutsNamed(name);
  expect(lays, `un seul layout ${name}`).toHaveLength(1);
  expectFullPage(lays[0]);
  expect(lays[0]!.sourceId).toBe(pls[0]!.playlistId);
  expect(lays[0]!.publishedStatusId).toBe(1);
  const row = await broadcastRow(broadcastId);
  const event = b.mock.state.events.get(row.xiboEventId ?? -1);
  expect(event, "événement enregistré présent dans Xibo").toBeDefined();
  expect(event!.campaignId).toBe(lays[0]!.campaignId);
  expect([...event!.displayGroupIds].sort()).toEqual([...displayGroupIds].sort());
  return { layout: lays[0]!, playlist: pls[0]!, event: event! };
}

/**
 * Aucun objet Tevee orphelin dans Xibo : chaque playlist / layout `tevee-express-…`
 * ou `tevee-campagne-…` appartient à un contenu encore attendu (`expected`
 * = noms attendus), aucun layout `type=media`, aucun layout dont la playlist
 * a disparu, aucun événement vers une campagne disparue, aucune campagne
 * Xibo de campagne sans layout.
 */
function expectNoOrphans(expected: { names?: string[]; campaignBases?: string[] } = {}) {
  const s = b.mock.state;
  const names = new Set(expected.names ?? []);
  const isOurs = (n: string) => n.startsWith("tevee-express-") || n.startsWith("tevee-campagne-");
  expect([...s.playlists.values()].filter((p) => isOurs(p.name) && !names.has(p.name)).map((p) => p.name)).toEqual([]);
  expect([...s.layouts.values()].filter((l) => isOurs(l.layout) && !names.has(l.layout)).map((l) => l.layout)).toEqual([]);
  expect([...s.layouts.values()].filter((l) => l.sourceType === "media").map((l) => l.layout)).toEqual([]);
  expect(
    [...s.layouts.values()].filter((l) => l.sourceType === "playlist" && !s.playlists.has(l.sourceId)).map((l) => l.layout),
  ).toEqual([]);
  expect([...s.events.values()].filter((e) => e.campaignId !== null && !s.campaigns.has(e.campaignId))).toEqual([]);
  const bases = new Set(expected.campaignBases ?? []);
  expect(
    [...s.campaigns.values()]
      .filter((c) => c.isLayoutSpecific === 0 && isOurs(c.name ?? "") && !bases.has(c.name ?? ""))
      .map((c) => c.name),
  ).toEqual([]);
  // Nos noms attendus : jamais en double.
  for (const n of names) {
    expect(playlistsNamed(n).length, `playlist ${n}`).toBeLessThanOrEqual(1);
    expect(layoutsNamed(n).length, `layout ${n}`).toBeLessThanOrEqual(1);
  }
}

/** Contenu diffusable : campagne existante dont chaque layout existe, publié, pleine page, avec sa playlist non vide. */
function campaignPlayable(campaignId: number | null): boolean {
  if (campaignId === null) return false;
  const s = b.mock.state;
  const c = s.campaigns.get(campaignId);
  if (!c || c.layoutIds.length === 0) return false;
  return c.layoutIds.every((id) => {
    const l = s.layouts.get(id);
    return (
      l !== undefined &&
      l.publishedStatusId === 1 &&
      l.sourceType === "playlist" &&
      s.playlists.has(l.sourceId) &&
      widgetsOf(l.sourceId).length > 0
    );
  });
}

/**
 * Espionne chaque écriture envoyée à Xibo par le worker : après chacune,
 * `check()` doit être vrai (sinon l'opération fautive est notée).
 */
function watchWrites(xibo: XiboClient, check: () => string | null): { violations: string[]; stop: () => void } {
  const violations: string[] = [];
  const methods = [
    "deleteScheduleEvent",
    "updateScheduleEvent",
    "createScheduleEvent",
    "deleteCampaign",
    "deleteLayout",
    "deletePlaylist",
    "deleteWidget",
    "editLayout",
    "createCampaign",
  ] as const;
  const target = xibo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const originals = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  for (const m of methods) {
    const orig = target[m]!.bind(xibo);
    originals.set(m, target[m]!);
    target[m] = async (...args: unknown[]) => {
      try {
        return await orig(...args);
      } finally {
        const problem = check();
        if (problem) violations.push(`${m}(${JSON.stringify(args[0])}) : ${problem}`);
      }
    };
  }
  return {
    violations,
    stop: () => {
      for (const [m] of originals) delete target[m];
    },
  };
}

// ---------------------------------------------------------------------------
describe("QA T22 — diffusion express (layouts cachés de GET /layout)", () => {
  let s1: Screen;
  let s3: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    hideLayouts();
  });

  const launch = (mediaId: string, screenIds: string[], now = new Date()) => {
    clockAt(now);
    return createExpressBroadcast(b.ctx.a, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  };

  it("image puis vidéo sur le même écran : la vidéo remplace l'image, chacune pleine page, l'image est retirée sans orphelin ; arrêt → plus rien", async () => {
    const image = await makeMedia("Affiche", b.ids.A);
    const video = await makeMedia("Clip", b.ids.A, "video", 30);
    const t0 = new Date();
    const first = await launch(image.id, [s1.id], t0);
    await runAll();
    await expectExpress(first.broadcast.id, image.xiboMediaId!, [s1.xiboDisplayGroupId!]);

    // Pendant le remplacement, l'écran n'est jamais sans rien : sa liste de base
    // (événement « toujours », layout pleine page) reste en place, et toute
    // diffusion express encore planifiée sur lui diffuse un contenu complet.
    // (L'ordre « retrait de l'ancienne puis lancement de la nouvelle » vient de
    // T10b1b, pas de T22 : un court intervalle sans diffusion express est possible.)
    const watch = watchWrites(b.xibo, () => {
      const base = b.mock.state.layouts.get(s1.xiboLayoutId!);
      const always = [...b.mock.state.events.values()].some(
        (e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!) && e.campaignId === base?.campaignId,
      );
      if (!always || !base || !b.mock.state.playlists.has(base.sourceId)) return "liste de base de l'écran absente";
      const broken = expressEvents().filter(
        (e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!) && !campaignPlayable(e.campaignId),
      );
      return broken.length === 0 ? null : `diffusion express planifiée sans contenu complet (événement ${broken[0]!.eventId})`;
    });
    const second = await launch(video.id, [s1.id], new Date(t0.getTime() + MIN));
    await runAll();
    watch.stop();
    expect(watch.violations).toEqual([]);
    expect((await broadcastRow(first.broadcast.id)).status).toBe("cancelled");
    const { layout } = await expectExpress(second.broadcast.id, video.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    // Vidéo : zone pleine page (le média fait 640×360).
    expect(layout.regions[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(expressEvents()).toHaveLength(1);
    expectNoOrphans({ names: [expressLayoutName(second.broadcast.id)] });

    // Arrêt.
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, second.broadcast.id, { data, now: new Date(t0.getTime() + 2 * MIN) });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(expressEvents()).toEqual([]);
    expectNoOrphans();
    // La liste de l'écran n'est pas touchée.
    expectFullPage(b.mock.state.layouts.get(s1.xiboLayoutId!));
    expect(b.mock.state.playlists.has(s1.xiboPlaylistId!)).toBe(true);
  });

  it("reprise partielle : A sur 2 écrans, B sur 1 → A garde son layout et son événement (même n°) pour l'autre écran, aucun doublon ; fin naturelle de chacune → plus rien", async () => {
    const promo = await makeMedia("Promo", b.ids.A);
    const soldes = await makeMedia("Soldes", b.ids.A, "video", 15);
    const t0 = new Date();
    const a = await launch(promo.id, [s1.id, s3.id], t0);
    await runAll();
    const before = await expectExpress(a.broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!]);

    const from = b.mock.requests().length;
    const second = await launch(soldes.id, [s3.id], new Date(t0.getTime() + MIN));
    await runAll();
    const after = await expectExpress(a.broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    expect(after.layout.layoutId).toBe(before.layout.layoutId);
    expect(after.playlist.playlistId).toBe(before.playlist.playlistId);
    expect(after.event.eventId).toBe(before.event.eventId);
    await expectExpress(second.broadcast.id, soldes.xiboMediaId!, [s3.xiboDisplayGroupId!]);
    // Rien de A n'est recréé ni supprimé pendant la reprise.
    expect(requests(from, "DELETE", /^\/api\/(layout|playlist)\//)).toEqual([]);
    expect(expressEvents()).toHaveLength(2);
    expectNoOrphans({ names: [expressLayoutName(a.broadcast.id), expressLayoutName(second.broadcast.id)] });

    // Fin naturelle des deux (heure du worker après la fin).
    clockAt(new Date(t0.getTime() + 2 * HOUR));
    await resyncExpress(a.broadcast.id);
    await resyncExpress(second.broadcast.id);
    await runAll();
    expect((await broadcastRow(a.broadcast.id)).status).toBe("ended");
    expect((await broadcastRow(second.broadcast.id)).status).toBe("ended");
    expect(expressEvents()).toEqual([]);
    expectNoOrphans();
  });

  it("même média sur deux diffusions en cours : arrêter l'une ne touche jamais le layout ni la playlist de l'autre (rapport du média partagé)", async () => {
    const promo = await makeMedia("Promo", b.ids.A);
    const t0 = new Date();
    const one = await launch(promo.id, [s1.id], t0);
    await runAll();
    const two = await launch(promo.id, [s3.id], new Date(t0.getTime() + MIN));
    await runAll();
    const kept = await expectExpress(two.broadcast.id, promo.xiboMediaId!, [s3.xiboDisplayGroupId!]);
    await cancelExpressBroadcast(b.ctx.a, one.broadcast.id, { data, now: new Date(t0.getTime() + 2 * MIN) });
    await runAll();
    const still = await expectExpress(two.broadcast.id, promo.xiboMediaId!, [s3.xiboDisplayGroupId!]);
    expect(still.layout.layoutId).toBe(kept.layout.layoutId);
    expect(still.event.eventId).toBe(kept.event.eventId);
    expectNoOrphans({ names: [expressLayoutName(two.broadcast.id)] });
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 — « Jusqu'à la fermeture » sur deux restaurants", () => {
  it("une diffusion par restaurant, chacune avec SA playlist et SON layout pleine page, sur SON écran ; la fin de l'une ne touche pas l'autre ; aucun orphelin", async () => {
    // Jeudi 26 novembre 2026, 18:00 à Paris (UTC+1) ; worker réglé sur cette heure.
    const now = new Date("2026-11-26T17:00:00Z");
    await data.restaurants.rename(b.ctx.admin, b.ids.restaurantA, "Bastille");
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine", b.ids.restaurantA);
    const montmartre = (await data.restaurants.create(b.ctx.admin, b.ids.A, "Montmartre")).id;
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse", montmartre);
    hideLayouts();
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "01:30");
    const video = await makeMedia("Clip", b.ids.A, "video", 20);
    clockAt(now);
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: video.id, screenIds: [s1.id, s3.id] }, { data, now });
    expect(created).toHaveLength(2);
    await runAll();
    const [bastille, mont] = created;
    for (const c of created) expect((await job(c.job.id)).status).toBe("succeeded");
    const e1 = await expectExpress(bastille!.broadcast.id, video.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    const e2 = await expectExpress(mont!.broadcast.id, video.xiboMediaId!, [s3.xiboDisplayGroupId!]);
    expect(e1.layout.layoutId).not.toBe(e2.layout.layoutId);
    expect(e1.playlist.playlistId).not.toBe(e2.playlist.playlistId);
    expect(expressEvents()).toHaveLength(2);
    expectNoOrphans({ names: [expressLayoutName(bastille!.broadcast.id), expressLayoutName(mont!.broadcast.id)] });

    // 23:31 à Paris : Bastille fermé, Montmartre continue.
    clockAt(new Date("2026-11-26T22:31:00Z"));
    await resyncExpress(bastille!.broadcast.id);
    await resyncExpress(mont!.broadcast.id);
    await runAll();
    expect((await broadcastRow(bastille!.broadcast.id)).status).toBe("ended");
    expect((await broadcastRow(mont!.broadcast.id)).status).toBe("active");
    const still = await expectExpress(mont!.broadcast.id, video.xiboMediaId!, [s3.xiboDisplayGroupId!]);
    expect(still.layout.layoutId).toBe(e2.layout.layoutId);
    expect(still.event.eventId).toBe(e2.event.eventId);
    expectNoOrphans({ names: [expressLayoutName(mont!.broadcast.id)] });

    // 01:31 : Montmartre fermé.
    clockAt(new Date("2026-11-27T00:31:00Z"));
    await resyncExpress(mont!.broadcast.id);
    await runAll();
    expect((await broadcastRow(mont!.broadcast.id)).status).toBe("ended");
    expect(expressEvents()).toEqual([]);
    expectNoOrphans();
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 — campagnes : ordre, bascule sans trou, pause / reprise", () => {
  let s1: Screen;
  let s3: Screen;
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

  /** Médias diffusés par la campagne Xibo enregistrée, design par design, dans l'ordre. */
  async function designsOf(campaignId: string) {
    const row = (await campaignRow(campaignId))!;
    const c = b.mock.state.campaigns.get(row.xiboCampaignId!)!;
    expect(c.layoutIds).toEqual(row.xiboLayoutIds);
    return c.layoutIds.map((id) => {
      const l = b.mock.state.layouts.get(id)!;
      expectFullPage(l);
      expect(l.publishedStatusId).toBe(1);
      const ws = widgetsOf(l.sourceId);
      expect(ws).toHaveLength(1);
      return ws[0]!.mediaIds[0];
    });
  }

  const eventsOfCampaign = async (campaignId: string) => {
    const row = (await campaignRow(campaignId))!;
    return [...b.mock.state.events.values()].filter((e) => e.campaignId === row.xiboCampaignId).map((e) => e.eventId).sort();
  };

  /** Chaque écran de la campagne a au moins un passage de campagne qui diffuse un contenu complet. */
  const everyScreenCovered = (groups: number[]) => () => {
    for (const g of groups) {
      const ok = [...b.mock.state.events.values()].some(
        (e) =>
          e.displayGroupIds.includes(g) &&
          b.mock.state.campaigns.get(e.campaignId ?? -1)?.isLayoutSpecific === 0 &&
          campaignPlayable(e.campaignId),
      );
      if (!ok) return `groupe ${g} sans passage de campagne diffusable`;
    }
    return null;
  };

  it("3 designs gardent leur ordre ; ordre changé → nouveau contenu dans le nouvel ordre, mêmes événements, aucun trou pendant la bascule, aucun orphelin", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Clip", b.ids.A, "video", 25);
    const m3 = await makeMedia("Menu", b.ids.A);
    const { campaign, job: j } = await createCampaign(b.ctx.a, form([m3.id, m1.id, m2.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await designsOf(campaign.id)).toEqual([m3.xiboMediaId, m1.xiboMediaId, m2.xiboMediaId]);
    const events = await eventsOfCampaign(campaign.id);
    expect(events).toHaveLength(2);
    const base1 = b.mock.state.campaigns.get((await campaignRow(campaign.id))!.xiboCampaignId!)!.name!;
    expectNoOrphans({ names: layoutsStarting(campaignObjectPrefix(campaign.id)).map((l) => l.layout), campaignBases: [base1] });

    const watch = watchWrites(b.xibo, everyScreenCovered([s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!]));
    const { job: j2 } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id, m3.id, m1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    watch.stop();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(watch.violations).toEqual([]);
    expect(await designsOf(campaign.id)).toEqual([m2.xiboMediaId, m3.xiboMediaId, m1.xiboMediaId]);
    expect(await eventsOfCampaign(campaign.id)).toEqual(events);
    const base2 = b.mock.state.campaigns.get((await campaignRow(campaign.id))!.xiboCampaignId!)!.name!;
    expect(base2).not.toBe(base1);
    expect(playlistsStarting(campaignObjectPrefix(campaign.id))).toHaveLength(3);
    expectNoOrphans({ names: layoutsStarting(campaignObjectPrefix(campaign.id)).map((l) => l.layout), campaignBases: [base2] });

    await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect(await campaignRow(campaign.id)).toBeUndefined();
    expectNoOrphans();
  });

  it("pause → passages retirés, contenu gardé ; reprise → même contenu réutilisé (rien recréé), mêmes designs ; suppression → plus rien", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Clip", b.ids.A, "video", 25);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id, m2.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const row = (await campaignRow(campaign.id))!;
    const playlists = playlistsStarting(campaignObjectPrefix(campaign.id)).map((p) => p.playlistId).sort();

    const { job: p } = await pauseCampaign(b.ctx.a, campaign.id, { data });
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect(await eventsOfCampaign(campaign.id)).toEqual([]);
    expect(campaignPlayable(row.xiboCampaignId)).toBe(true);
    expect(playlistsStarting(campaignObjectPrefix(campaign.id)).map((x) => x.playlistId).sort()).toEqual(playlists);

    const from = b.mock.requests().length;
    const { job: r } = await resumeCampaign(b.ctx.a, campaign.id, { data, now: new Date("2026-12-15T12:00:00Z") });
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    const resumed = (await campaignRow(campaign.id))!;
    expect(resumed.xiboCampaignId).toBe(row.xiboCampaignId);
    expect(resumed.xiboLayoutIds).toEqual(row.xiboLayoutIds);
    expect(await designsOf(campaign.id)).toEqual([m1.xiboMediaId, m2.xiboMediaId]);
    expect(await eventsOfCampaign(campaign.id)).toHaveLength(2);
    expect(requests(from, "POST", /^\/api\/(playlist|layout\/fullscreen|campaign|playlist\/library\/assign\/\d+)$/)).toEqual([]);
    expect(requests(from, "DELETE", /^\/api\/(layout|playlist|campaign)\//)).toEqual([]);

    await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expectNoOrphans();
    expect(await b.xibo.isMediaUsed(m2.xiboMediaId!)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 — migration : express ET campagne « à l'ancienne » du même client, même média", () => {
  it("les deux passent en plein écran, mêmes numéros d'événements, ancien contenu retiré, rien de B touché", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const promo = await makeMedia("Promo", b.ids.A, "video", 18);
    const painB = await makeMedia("Pain", b.ids.B);
    const folderA = folderOf(b.ids.A).id;

    // B : une diffusion express en cours (nouvelle forme), qui ne doit jamais bouger.
    const t0 = new Date();
    clockAt(t0);
    const bExpress = await createExpressBroadcast(
      b.ctx.b,
      { mediaId: painB.id, screenIds: [s2.id], endsAt: new Date(t0.getTime() + HOUR) },
      { data, now: t0 },
    );
    // A : une diffusion express sur s1 et une campagne sur s3.
    const express = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(t0.getTime() + HOUR) },
      { data, now: t0 },
    );
    const { campaign } = await createCampaign(
      b.ctx.a,
      {
        name: "Soirée",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [promo.id],
        screenIds: [s3.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll();
    const bName = expressLayoutName(bExpress.broadcast.id);
    const bLayout = layoutsNamed(bName)[0]!;
    const bPlaylist = playlistsNamed(bName)[0]!;
    const bEvent = (await broadcastRow(bExpress.broadcast.id)).xiboEventId!;

    // On remet A dans l'état d'avant T22 : layouts type=media, plus de playlist dédiée.
    const name = expressLayoutName(express.broadcast.id);
    const expressEvent = (await broadcastRow(express.broadcast.id)).xiboEventId!;
    const legacyExpress = await b.xibo.createFullscreenLayout({ id: promo.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    b.mock.state.events.get(expressEvent)!.campaignId = legacyExpress.campaignId;
    for (const l of layoutsNamed(name)) if (l.layoutId !== legacyExpress.layoutId) await b.xibo.deleteLayout(l.layoutId);
    for (const p of playlistsNamed(name)) await b.xibo.deletePlaylist(p.playlistId);
    // T22 tour 2 : renommé APRÈS la suppression du nouveau layout (le simulé refuse deux layouts du même nom).
    await b.xibo.editLayout(legacyExpress.layoutId, { name, folderId: folderA });
    await b.xibo.publishLayout(legacyExpress.layoutId);

    const current = (await campaignRow(campaign.id))!;
    const campaignEvents = [...b.mock.state.events.values()].filter((e) => e.campaignId === current.xiboCampaignId).map((e) => e.eventId);
    expect(campaignEvents).toHaveLength(1);
    const prefix = campaignObjectPrefix(campaign.id);
    const legacyBase = `${prefix}abcdef0123`;
    const legacyLayout = await b.xibo.createFullscreenLayout({ id: promo.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(legacyLayout.layoutId, { name: `${legacyBase}-1`, folderId: folderA });
    await b.xibo.publishLayout(legacyLayout.layoutId);
    const legacyCampaign = await b.xibo.createCampaign({ name: legacyBase, folderId: folderA, layoutIds: [legacyLayout.layoutId] });
    for (const id of campaignEvents) b.mock.state.events.get(id)!.campaignId = legacyCampaign.campaignId;
    await b.xibo.deleteCampaign(current.xiboCampaignId!);
    for (const id of current.xiboLayoutIds) await b.xibo.deleteLayout(id);
    for (const p of playlistsStarting(prefix)) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacyCampaign.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(promo.xiboMediaId) })
      .where(eq(campaigns.id, campaign.id));
    expect([...b.mock.state.layouts.values()].filter((l) => l.sourceType === "media")).toHaveLength(2);

    // Le worker repasse sur les deux (relance express ; campagne mise à jour sans changement).
    const watch = watchWrites(b.xibo, () => {
      const e1 = b.mock.state.events.get(expressEvent);
      if (!e1 || !campaignPlayable(e1.campaignId) && !legacyPlayable(e1.campaignId)) return "diffusion express sans contenu";
      for (const id of campaignEvents) {
        const e = b.mock.state.events.get(id);
        if (!e || (!campaignPlayable(e.campaignId) && !legacyPlayable(e.campaignId))) return "campagne sans contenu";
      }
      return null;
    });
    await resyncExpress(express.broadcast.id);
    await updateCampaign(
      b.ctx.a,
      campaign.id,
      {
        name: "Soirée",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [promo.id],
        screenIds: [s3.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll();
    watch.stop();
    expect(watch.violations).toEqual([]);

    expect((await broadcastRow(express.broadcast.id)).xiboEventId).toBe(expressEvent);
    await expectExpress(express.broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    const after = (await campaignRow(campaign.id))!;
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === after.xiboCampaignId).map((e) => e.eventId)).toEqual(campaignEvents);
    expect(b.mock.state.layouts.has(legacyExpress.layoutId)).toBe(false);
    expect(b.mock.state.layouts.has(legacyLayout.layoutId)).toBe(false);
    expect(b.mock.state.campaigns.has(legacyCampaign.campaignId)).toBe(false);
    // B intact.
    expect(b.mock.state.layouts.get(bLayout.layoutId)).toEqual(bLayout);
    expect(b.mock.state.playlists.has(bPlaylist.playlistId)).toBe(true);
    expect(b.mock.state.events.get(bEvent)!.campaignId).toBe(bLayout.campaignId);
    const afterBase = b.mock.state.campaigns.get(after.xiboCampaignId!)!.name!;
    expectNoOrphans({
      names: [name, bName, ...layoutsStarting(prefix).map((l) => l.layout)],
      campaignBases: [afterBase],
    });

    /** Ancien layout type=media complet (état légitime avant la bascule). */
    function legacyPlayable(campaignId: number | null): boolean {
      if (campaignId === null) return false;
      const c = b.mock.state.campaigns.get(campaignId);
      return !!c && c.layoutIds.length > 0 && c.layoutIds.every((id) => b.mock.state.layouts.get(id)?.publishedStatusId === 1);
    }
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 — rapport GET /playlist/usage/layouts dans des formes variées (2e passage d'une diffusion)", () => {
  let s1: Screen;
  let s2: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
  });

  async function launched() {
    const promo = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    clockAt(now);
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    const before = await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    return { promo, broadcast, before };
  }

  const usage = (body: unknown, total: number) =>
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: JSON.stringify(body),
      contentType: "application/json",
      headers: { "X-Total-Count": String(total) },
    });

  it("{ data: [...] } avec tous les champs : reprise sans rien recréer", async () => {
    const { promo, broadcast, before } = await launched();
    const l = before.layout;
    usage({ data: [{ layoutId: l.layoutId, layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId }] }, 1);
    const from = b.mock.requests().length;
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    expect(after.layout.layoutId).toBe(l.layoutId);
    expect(requests(from, "POST", /^\/api\/layout\/fullscreen$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
  });

  it("liste sans campaignId ni état de publication (layouts cachés) : erreur claire, aucun doublon, rien supprimé, la diffusion continue", async () => {
    const { promo, broadcast, before } = await launched();
    usage([{ layoutId: before.layout.layoutId, layout: before.layout.layout }], 1);
    const from = b.mock.requests().length;
    const j = await resyncExpress(broadcast.id);
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    // Message du commerçant : clair, sans jargon Xibo.
    expect(done.error ?? "").not.toMatch(/layout|playlist|Xibo|usage/i);
    expect(b.logs.some((x) => x.level === "warn" && x.message.includes(`layout n° ${before.layout.layoutId}`))).toBe(true);
    expect(requests(from, "POST", /^\/api\/(layout\/fullscreen|playlist)$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
    expect(requests(from, "PUT", /^\/api\/layout\//)).toEqual([]);
    b.mock.clearFaults();
    // Toujours en place, toujours « en cours ».
    expect((await broadcastRow(broadcast.id)).status).toBe("active");
    await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
  });

  it("brouillon listé avant le layout publié : le publié est gardé, le brouillon n'est ni publié ni supprimé pendant la diffusion", async () => {
    const { promo, broadcast, before } = await launched();
    const l = before.layout;
    usage(
      [
        { layoutId: 1, layout: l.layout, campaignId: 999, publishedStatusId: 2, folderId: l.folderId },
        { layoutId: l.layoutId, layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId },
      ],
      2,
    );
    const from = b.mock.requests().length;
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(requests(from, "PUT", /^\/api\/layout\/publish\//)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
    const after = await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    expect(after.layout.layoutId).toBe(l.layoutId);
  });

  it("panne 500 du rapport : la tâche échoue (réessais), aucun doublon ; panne levée → tout reprend", async () => {
    const { promo, broadcast } = await launched();
    b.mock.control({ type: "http", method: "GET", path: "/api/playlist/usage/layouts/*", status: 500 });
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toHaveLength(1);
    b.mock.clearFaults();
    const j2 = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
    expectNoOrphans({ names: [expressLayoutName(broadcast.id)] });
  });

  // DÉFAUT (non bloquant, dépend du vrai Xibo) : si le rapport dit « not in use »
  // alors que le layout existe (et qu'il est caché de GET /layout), le worker
  // ne peut pas le voir et en crée un second ; l'ancien reste orphelin.
  // T22 tour 2 : passe dans le Xibo simulé (`it`) : le layout invisible est
  // retrouvé par le rapport d'utilisation du MÉDIA (même nom, même dossier),
  // renommé « -ancien-<id> », puis retiré après la bascule de l'événement. Sur
  // le vrai Xibo, cela dépend encore de la forme de GET /library/usage/layouts
  // (à vérifier par Mehdi, docs/xibo-api.md).
  it("rapport « not in use » alors que le layout existe : jamais de second layout", async () => {
    const { broadcast } = await launched();
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: JSON.stringify({ data: "Specified Playlist item is not in use." }),
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(layoutsNamed(expressLayoutName(broadcast.id))).toHaveLength(1);
  });

  // DÉFAUT BLOQUANT (T22, régression : avant T22 le layout était retrouvé par
  // son nom exact) : les lignes du rapport d'utilisation étaient prises sans
  // vérifier qu'elles sont à nous (nom / dossier). CORRIGÉ (T22 tour 2) : `it`.
  it("un layout d'un AUTRE client listé dans le rapport de notre playlist : à l'arrêt, ni ce layout ni ses passages ne sont supprimés", async () => {
    const { broadcast, before } = await launched();
    // Layout de B (autre dossier, autre nom), planifié sur l'écran de B.
    const pain = await makeMedia("Pain", b.ids.B);
    const plB = await b.xibo.createPlaylist({ name: "Menu B", folderId: folderOf(b.ids.B).id });
    await b.xibo.assignMediaToPlaylist(plB.playlistId, { mediaIds: [pain.xiboMediaId!] });
    const layoutB = await b.xibo.createFullscreenLayout({ id: plB.playlistId, type: "playlist" });
    await b.xibo.editLayout(layoutB.layoutId, { name: "Menu B", folderId: folderOf(b.ids.B).id });
    await b.xibo.publishLayout(layoutB.layoutId);
    const eventB = await b.xibo.createScheduleEvent({
      eventTypeId: 1,
      campaignId: layoutB.campaignId,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 0,
      displayOrder: 0,
      syncTimezone: false,
      fromDt: "2026-12-01 00:00:00",
      toDt: "2027-12-01 00:00:00",
    });
    const l = before.layout;
    usage(
      [
        { layoutId: l.layoutId, layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId },
        { layoutId: layoutB.layoutId, layout: "Menu B", campaignId: layoutB.campaignId, publishedStatusId: 1, folderId: folderOf(b.ids.B).id },
      ],
      2,
    );
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date(Date.now()) });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(layoutB.layoutId), "layout de B supprimé").toBe(true);
    expect(b.mock.state.events.has(eventB.eventId), "passage de B supprimé").toBe(true);
  });

  // DÉFAUT BLOQUANT (T22, régression : avant T22 le layout était retrouvé par
  // son nom exact) : les lignes du rapport d'utilisation étaient prises sans
  // vérifier qu'elles sont à nous (nom / dossier). CORRIGÉ (T22 tour 2) : `it`.
  it("rapport qui ne liste QUE le layout d'un autre client (le nôtre supprimé à la main) : ce layout n'est ni renommé, ni déplacé, ni planifié chez A", async () => {
    const { broadcast, before } = await launched();
    const pain = await makeMedia("Pain", b.ids.B);
    const folderB = folderOf(b.ids.B).id;
    const plB = await b.xibo.createPlaylist({ name: "Menu B", folderId: folderB });
    await b.xibo.assignMediaToPlaylist(plB.playlistId, { mediaIds: [pain.xiboMediaId!] });
    const layoutB = await b.xibo.createFullscreenLayout({ id: plB.playlistId, type: "playlist" });
    await b.xibo.editLayout(layoutB.layoutId, { name: "Menu B", folderId: folderB });
    await b.xibo.publishLayout(layoutB.layoutId);
    await b.xibo.deleteLayout(before.layout.layoutId);
    usage([{ layoutId: layoutB.layoutId, layout: "Menu B", campaignId: layoutB.campaignId, publishedStatusId: 1, folderId: folderB }], 1);
    await resyncExpress(broadcast.id);
    await runAll();
    const lb = b.mock.state.layouts.get(layoutB.layoutId)!;
    expect(lb.layout).toBe("Menu B");
    expect(lb.folderId).toBe(folderB);
    expect(
      [...b.mock.state.events.values()].filter((e) => e.campaignId === layoutB.campaignId && e.displayGroupIds.includes(s1.xiboDisplayGroupId!)),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 — campagne : rapport d'utilisation qui liste le layout d'un autre client", () => {
  // DÉFAUT BLOQUANT (T22, régression : avant T22 le layout était retrouvé par
  // son nom exact) : les lignes du rapport d'utilisation étaient prises sans
  // vérifier qu'elles sont à nous (nom / dossier). CORRIGÉ (T22 tour 2) : `it`.
  it("suppression de la campagne : le layout de B listé par le rapport d'une de nos playlists n'est ni supprimé ni dépouillé de ses passages", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const m1 = await makeMedia("Café", b.ids.A);
    const pain = await makeMedia("Pain", b.ids.B);
    const { campaign } = await createCampaign(
      b.ctx.a,
      {
        name: "Soirée",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [m1.id],
        screenIds: [s1.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll();
    const folderB = folderOf(b.ids.B).id;
    const plB = await b.xibo.createPlaylist({ name: "Menu B", folderId: folderB });
    await b.xibo.assignMediaToPlaylist(plB.playlistId, { mediaIds: [pain.xiboMediaId!] });
    const layoutB = await b.xibo.createFullscreenLayout({ id: plB.playlistId, type: "playlist" });
    await b.xibo.editLayout(layoutB.layoutId, { name: "Menu B", folderId: folderB });
    await b.xibo.publishLayout(layoutB.layoutId);
    const eventB = await b.xibo.createScheduleEvent({
      eventTypeId: 1,
      campaignId: layoutB.campaignId,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 0,
      displayOrder: 0,
      syncTimezone: false,
      fromDt: "2026-12-01 00:00:00",
      toDt: "2027-12-01 00:00:00",
    });
    const ours = (await campaignRow(campaign.id))!.xiboLayoutIds[0]!;
    const l = b.mock.state.layouts.get(ours)!;
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: JSON.stringify([
        { layoutId: l.layoutId, layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId },
        { layoutId: layoutB.layoutId, layout: "Menu B", campaignId: layoutB.campaignId, publishedStatusId: 1, folderId: folderB },
      ]),
      contentType: "application/json",
      headers: { "X-Total-Count": "2" },
    });
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(layoutB.layoutId), "layout de B supprimé").toBe(true);
    expect(b.mock.state.events.has(eventB.eventId), "passage de B supprimé").toBe(true);
  });
});

describe("QA T22 — isolation", () => {
  it("tâches forgées (client B, diffusion / campagne de A) : rien n'est lu ni touché chez A ; B ne peut ni arrêter ni supprimer", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const promo = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    clockAt(now);
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    const { campaign } = await createCampaign(
      b.ctx.a,
      {
        name: "Soirée",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [promo.id],
        screenIds: [s3.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll();
    const snapshot = () =>
      JSON.stringify({
        p: [...b.mock.state.playlists.keys()].sort(),
        l: [...b.mock.state.layouts.keys()].sort(),
        c: [...b.mock.state.campaigns.keys()].sort(),
        e: [...b.mock.state.events.values()].map((e) => [e.eventId, e.campaignId, e.displayGroupIds]).sort(),
      });
    const before = snapshot();

    await expect(cancelExpressBroadcast(b.ctx.b, broadcast.id, { data, now })).rejects.toBeInstanceOf(NotFoundError);
    await expect(deleteCampaign(b.ctx.b, campaign.id, { data, now: CAMPAIGN_NOW })).rejects.toBeInstanceOf(NotFoundError);
    await expect(pauseCampaign(b.ctx.b, campaign.id, { data })).rejects.toBeInstanceOf(NotFoundError);

    const from = b.mock.requests().length;
    const forged = await b.handle.db
      .insert(jobs)
      .values([
        { type: "sync_express", clientId: b.ids.B, createdByRole: "system", payload: { broadcastId: broadcast.id, syncRequests: 0 } },
        { type: "sync_campaign", clientId: b.ids.B, createdByRole: "system", payload: { campaignId: campaign.id, syncRequests: 0 } },
      ])
      .returning();
    await runAll();
    for (const f of forged) expect(["succeeded", "failed"]).toContain((await job(f.id)).status);
    expect(snapshot()).toBe(before);
    expect(requests(from, "DELETE", /./)).toEqual([]);
    expect(requests(from, "POST", /^\/api\/(playlist|layout\/fullscreen|campaign|schedule)$/)).toEqual([]);
  });

  it("playlist homonyme chez B AVEC un layout planifié : la diffusion de A ne la réutilise pas, et son arrêt ne supprime ni la playlist ni le layout de B", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    hideLayouts();
    const promo = await makeMedia("Promo", b.ids.A);
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    clockAt(now);
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    const name = expressLayoutName(broadcast.id);
    const inB = await b.xibo.createPlaylist({ name, folderId: folderOf(b.ids.B).id });
    await b.xibo.assignMediaToPlaylist(inB.playlistId, { mediaIds: [pain.xiboMediaId!] });
    const layoutB = await b.xibo.createFullscreenLayout({ id: inB.playlistId, type: "playlist" });
    await b.xibo.editLayout(layoutB.layoutId, { name, folderId: folderOf(b.ids.B).id });
    await b.xibo.publishLayout(layoutB.layoutId);
    const inRoot = await b.xibo.createPlaylist({ name });
    await b.xibo.assignMediaToPlaylist(inRoot.playlistId, { mediaIds: [promo.xiboMediaId!] });
    await runAll();
    const ours = playlistsNamed(name).filter((p) => p.folderId === folderOf(b.ids.A).id);
    expect(ours).toHaveLength(1);
    expect(widgetsOf(inB.playlistId).map((w) => w.mediaIds)).toEqual([[pain.xiboMediaId]]);
    expect(widgetsOf(inRoot.playlistId).map((w) => w.mediaIds)).toEqual([[promo.xiboMediaId]]);
    const row = await broadcastRow(broadcast.id);
    expect(b.mock.state.events.get(row.xiboEventId!)!.campaignId).not.toBe(layoutB.campaignId);
    expect(b.mock.state.events.get(row.xiboEventId!)!.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);

    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect(b.mock.state.playlists.has(inB.playlistId)).toBe(true);
    expect(b.mock.state.playlists.has(inRoot.playlistId)).toBe(true);
    expect(b.mock.state.layouts.has(layoutB.layoutId)).toBe(true);
    expect(widgetsOf(inB.playlistId)).toHaveLength(1);
    expect(playlistsNamed(name).filter((p) => p.folderId === folderOf(b.ids.A).id)).toEqual([]);
    expect(s2.clientId).toBe(b.ids.B);
  });
});

// ---------------------------------------------------------------------------
describe("QA T22 / T20 — média en conversion pendant la construction de la playlist", () => {
  let s1: Screen;
  let s3: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    hideLayouts();
  });

  it("express : média pas prêt → « en préparation », playlist vide gardée sans doublon pendant l'attente ; annulée pendant l'attente → playlist retirée, aucun orphelin", async () => {
    const promo = await makeMedia("Promo", b.ids.A);
    b.mock.control({ type: "mediaReleased", mediaId: promo.xiboMediaId!, released: 0 });
    const now = new Date();
    clockAt(now);
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll(15);
    expect((await job(j.id)).status).toBe("waiting");
    expect((await broadcastRow(broadcast.id)).status).toBe("pending");
    const name = expressLayoutName(broadcast.id);
    expect(playlistsNamed(name).length).toBeLessThanOrEqual(1);
    expect(layoutsNamed(name)).toEqual([]);
    expect(expressEvents()).toEqual([]);

    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await broadcastRow(broadcast.id)).status).toBe("cancelled");
    expect(playlistsNamed(name)).toEqual([]);
    expectNoOrphans();
  });

  it("express : média repassé « en conversion » entre l'ajout à la playlist et la création du layout → attente, puis un seul widget, un seul layout", async () => {
    const promo = await makeMedia("Promo", b.ids.A);
    // L'ajout du média réussit, puis le média repasse en conversion juste après.
    const xibo = b.xibo as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const assign = xibo.assignMediaToPlaylist!.bind(b.xibo);
    let flipped = false;
    xibo.assignMediaToPlaylist = async (...a: unknown[]) => {
      const r = await assign(...a);
      if (!flipped) {
        flipped = true;
        b.mock.control({ type: "mediaReleased", mediaId: promo.xiboMediaId!, released: 0 });
      }
      return r;
    };
    const now = new Date();
    clockAt(now);
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll(10);
    expect((await job(j.id)).status).toBe("waiting");
    const name = expressLayoutName(broadcast.id);
    expect(layoutsNamed(name)).toEqual([]);
    expect(playlistsNamed(name)).toHaveLength(1);
    expect(widgetsOf(playlistsNamed(name)[0]!.playlistId)).toHaveLength(1);

    b.mock.control({ type: "mediaReleased", mediaId: promo.xiboMediaId!, released: 1 });
    await runAll();
    delete xibo.assignMediaToPlaylist;
    expect((await job(j.id)).status).toBe("succeeded");
    await expectExpress(broadcast.id, promo.xiboMediaId!, [s1.xiboDisplayGroupId!]);
  });

  it("campagne à 2 designs, le 2e en conversion : le 1er construit une seule fois pendant l'attente ; prêt → ordre gardé, aucun doublon", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Clip", b.ids.A, "video", 20);
    b.mock.control({ type: "mediaReleased", mediaId: m2.xiboMediaId!, released: 0 });
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      {
        name: "Happy hour",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [m1.id, m2.id],
        screenIds: [s1.id, s3.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll(12);
    expect((await job(j.id)).status).toBe("waiting");
    const prefix = campaignObjectPrefix(campaign.id);
    expect(layoutsStarting(prefix)).toHaveLength(1);
    expect(playlistsStarting(prefix).length).toBeLessThanOrEqual(2);
    for (const p of playlistsStarting(prefix)) expect(widgetsOf(p.playlistId).length).toBeLessThanOrEqual(1);

    b.mock.control({ type: "mediaReleased", mediaId: m2.xiboMediaId!, released: 1 });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboLayoutIds.map((id) => widgetsOf(b.mock.state.layouts.get(id)!.sourceId)[0]!.mediaIds[0])).toEqual([
      m1.xiboMediaId,
      m2.xiboMediaId,
    ]);
    expect(layoutsStarting(prefix)).toHaveLength(2);
    expect(playlistsStarting(prefix)).toHaveLength(2);
    for (const id of row.xiboLayoutIds) expectFullPage(b.mock.state.layouts.get(id));
  });
});
