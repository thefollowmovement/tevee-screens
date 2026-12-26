// T22 tour 2 : protections du layout courant, noms uniques de Xibo pendant le
// passage au plein écran, reprise d'un layout créé mais pas renommé, et
// passage automatique des anciennes campagnes au plein écran (une tâche par
// campagne, une seule fois, isolée par client). Xibo simulé, layouts cachés de
// GET /layout comme sur le vrai Xibo 4.5.6.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { campaignObjectPrefix, FORMAT_MIGRATION_KEY, scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
import { CREATED_LAYOUTS_KEY } from "./jobs/fullscreen-content";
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
const CAMPAIGN_NOW = new Date("2026-10-01T10:00:00Z");
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const layoutsStarting = (prefix: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(prefix));
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const requests = (from: number, method: string, path: RegExp) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === method && path.test(r.path));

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

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

async function resyncExpress(broadcastId: string, clientId = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_express", clientId, createdByRole: "system", payload: { broadcastId, syncRequests: 0 } })
    .returning();
  return j!;
}

describe("T22 tour 2 — diffusion express : layout courant protégé, noms uniques, reprise", () => {
  let s1: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
  });

  async function launch() {
    const m = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const [layout] = layoutsNamed(expressLayoutName(broadcast.id));
    const eventId = (await broadcastRow(broadcast.id)).xiboEventId!;
    return { m, broadcast, layout: layout!, eventId };
  }

  it.each([
    ["même layoutId", (l: { layoutId: number; campaignId: number }) => ({ layoutId: l.layoutId, campaignId: l.campaignId })],
    ["autre layoutId, même campagne", (l: { layoutId: number; campaignId: number }) => ({ layoutId: 99_999, campaignId: l.campaignId })],
  ])(
    "rapport du média qui renvoie le layout courant (%s) sous le nom stable : ni l'événement ni le layout courants ne sont retirés",
    async (_label, row) => {
      const { broadcast, layout, eventId } = await launch();
      b.mock.control({
        type: "http",
        method: "GET",
        path: "/api/library/usage/layouts/*",
        status: 200,
        body: JSON.stringify([{ ...row(layout), layout: layout.layout, publishedStatusId: 1, folderId: layout.folderId }]),
        contentType: "application/json",
        headers: { "X-Total-Count": "1" },
      });
      const from = b.mock.requests().length;
      const j = await resyncExpress(broadcast.id);
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
      expect(b.mock.state.layouts.has(layout.layoutId)).toBe(true);
      expect(b.mock.state.events.get(eventId)?.campaignId).toBe(layout.campaignId);
      expect((await broadcastRow(broadcast.id)).xiboEventId).toBe(eventId);
      expect(requests(from, "DELETE", /^\/api\/(schedule|layout)\//)).toEqual([]);
      expect(b.mock.state.layouts.get(layout.layoutId)!.layout).toBe(expressLayoutName(broadcast.id));
    },
  );

  it("ancien layout qui ne peut pas être renommé : le nouveau prend un nom de repli, aucune boucle d'échecs, l'ancien est retiré", async () => {
    const { m, broadcast, eventId } = await launch();
    const name = expressLayoutName(broadcast.id);
    // État d'avant T22 : un layout type=media au nom stable vise l'événement.
    const legacy = await b.xibo.createFullscreenLayout({ id: m.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    b.mock.state.events.get(eventId)!.campaignId = legacy.campaignId;
    for (const l of layoutsNamed(name)) await b.xibo.deleteLayout(l.layoutId);
    for (const p of playlistsNamed(name)) await b.xibo.deletePlaylist(p.playlistId);
    await b.xibo.editLayout(legacy.layoutId, { name, folderId: folderOf(b.ids.A).id });
    await b.xibo.publishLayout(legacy.layoutId);
    // Xibo refuse de renommer l'ancien : le nouveau ne peut pas prendre le nom stable.
    b.mock.control({ type: "http", method: "PUT", path: `/api/layout/${legacy.layoutId}`, status: 422, body: '{"error":{"message":"refus"}}', contentType: "application/json" });

    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const [playlist] = playlistsNamed(name);
    const current = [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === playlist!.playlistId);
    expect(current).toHaveLength(1);
    expect(current[0]!.layout).toBe(`${name}-${current[0]!.layoutId}`);
    expect(b.mock.state.events.get(eventId)!.campaignId).toBe(current[0]!.campaignId);
    expect(b.mock.state.layouts.has(legacy.layoutId)).toBe(false);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("nom de repli"))).toBe(true);

    // Passage suivant : le layout au nom de repli est reconnu, rien n'est recréé ni renommé.
    b.mock.clearFaults();
    const from = b.mock.requests().length;
    const j2 = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(requests(from, "POST", /^\/api\/layout\/fullscreen$/)).toEqual([]);
    expect(requests(from, "PUT", /^\/api\/layout\/\d+$/)).toEqual([]);
  });

  it("layout créé mais pas renommé (réponse perdue) : repris au nouvel essai de la MÊME tâche grâce à son identifiant, aucun doublon", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    // Le renommage échoue (coupure) : l'essai s'arrête avec un layout au nom choisi par Xibo.
    b.mock.control({ type: "http", method: "PUT", path: "/api/layout/*", network: true, times: 1 });
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runNextJob(b.deps, JOB_HANDLERS);
    const created = [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.layout === expressLayoutName(broadcast.id));
    expect(created).toHaveLength(1);
    expect((await job(j.id)).payload[CREATED_LAYOUTS_KEY]).toEqual([created[0]!.layoutId]);
    // Nom donné par le vrai Xibo inconnu : on simule un nom sans rapport.
    created[0]!.layout = "Sans titre";
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const name = expressLayoutName(broadcast.id);
    const [playlist] = playlistsNamed(name);
    const layouts = [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === playlist!.playlistId);
    expect(layouts.map((l) => [l.layoutId, l.layout])).toEqual([[created[0]!.layoutId, name]]);
  });

  it("layout non renommé d'une AUTRE tâche (identifiant inconnu) : jamais repris ; un nouveau est créé et la ligne ignorée est notée", async () => {
    const { broadcast, layout } = await launch();
    b.mock.state.layouts.get(layout.layoutId)!.layout = "Sans titre";
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.get(layout.layoutId)!.layout).toBe("Sans titre");
    const [ours] = layoutsNamed(expressLayoutName(broadcast.id));
    expect(ours!.layoutId).not.toBe(layout.layoutId);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`layout n° ${layout.layoutId}`) && l.message.includes("pas à nous"))).toBe(true);
  });
});

describe("T22 tour 2 — passage automatique des anciennes campagnes au plein écran", () => {
  // T38 : worker et base à la date des campagnes (sinon elles sont terminées dès 2027, donc jamais migrées).
  beforeEach(() => b.shift(CAMPAIGN_NOW.getTime() - Date.now()));

  const form = (mediaIds: string[], screenIds: string[]): CampaignFormInput => ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
  });

  /** Remet la campagne dans l'état d'avant T22 (layout type=media, clé sans forme), mêmes événements. */
  async function makeLegacy(campaignId: string, clientId: string, xiboMediaId: number) {
    const current = await campaignRow(campaignId);
    const eventIds = [...b.mock.state.events.values()].filter((e) => e.campaignId === current.xiboCampaignId).map((e) => e.eventId);
    const prefix = campaignObjectPrefix(campaignId);
    const folderId = folderOf(clientId).id;
    const legacyLayout = await b.xibo.createFullscreenLayout({ id: xiboMediaId, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(legacyLayout.layoutId, { name: `${prefix}0123456789-1`, folderId });
    await b.xibo.publishLayout(legacyLayout.layoutId);
    const legacyCampaign = await b.xibo.createCampaign({ name: `${prefix}0123456789`, folderId, layoutIds: [legacyLayout.layoutId] });
    for (const id of eventIds) b.mock.state.events.get(id)!.campaignId = legacyCampaign.campaignId;
    await b.xibo.deleteCampaign(current.xiboCampaignId!);
    for (const id of current.xiboLayoutIds) await b.xibo.deleteLayout(id);
    for (const p of [...b.mock.state.playlists.values()].filter((x) => x.name.startsWith(prefix))) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacyCampaign.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(xiboMediaId) })
      .where(eq(campaigns.id, campaignId));
    return { eventIds, legacyLayout, legacyCampaign };
  }

  it("une tâche système par campagne active à l'ancienne forme, pour SON client, une seule fois ; la campagne passe en plein écran", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Pain", b.ids.B);
    const { campaign: cA } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: cB } = await createCampaign(b.ctx.b, form([mB.id], [s2.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: paused } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    // Déjà au nouveau format : rien à faire.
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);

    const legacyA = await makeLegacy(cA.id, b.ids.A, mA.xiboMediaId!);
    const legacyB = await makeLegacy(cB.id, b.ids.B, mB.xiboMediaId!);
    await makeLegacy(paused.id, b.ids.A, mA.xiboMediaId!);
    await pauseCampaign(b.ctx.a, paused.id, { data, now: CAMPAIGN_NOW });
    await runAll();

    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(2);
    const created = (await b.handle.db.select().from(jobs)).filter((x) => x.payload[FORMAT_MIGRATION_KEY] === true);
    expect(created.map((x) => [x.payload.campaignId, x.clientId, x.createdByRole]).sort()).toEqual(
      [
        [cA.id, b.ids.A, "system"],
        [cB.id, b.ids.B, "system"],
      ].sort(),
    );
    // Tâche déjà active : pas de seconde.
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);
    await runAll();
    for (const x of created) expect((await job(x.id)).status).toBe("succeeded");

    for (const [c, legacy] of [
      [cA, legacyA],
      [cB, legacyB],
    ] as const) {
      const row = await campaignRow(c.id);
      expect(row.xiboContentKey!.startsWith("playlist:")).toBe(true);
      const layout = b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!;
      expect(layout.sourceType).toBe("playlist");
      expect(layout.regions[0]).toMatchObject({ width: 1920, height: 1080, top: 0, left: 0 });
      expect([...b.mock.state.events.values()].filter((e) => e.campaignId === row.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(
        [...legacy.eventIds].sort(),
      );
      expect(b.mock.state.layouts.has(legacy.legacyLayout.layoutId)).toBe(false);
      expect(b.mock.state.campaigns.has(legacy.legacyCampaign.campaignId)).toBe(false);
    }
    // Chaque client garde ses objets dans SON dossier.
    expect(layoutsStarting(campaignObjectPrefix(cA.id)).every((l) => l.folderId === folderOf(b.ids.A).id)).toBe(true);
    expect(layoutsStarting(campaignObjectPrefix(cB.id)).every((l) => l.folderId === folderOf(b.ids.B).id)).toBe(true);
    // La campagne en pause n'est pas touchée (elle passera au plein écran à sa reprise).
    expect((await campaignRow(paused.id)).xiboContentKey).not.toMatch(/^playlist:/);
    // Une seule fois : même si l'ancienne forme réapparaissait, pas de nouvelle tâche.
    await b.handle.db.update(campaigns).set({ xiboContentKey: "123" }).where(eq(campaigns.id, cA.id));
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);
  });

  it("la tâche de passage échoue : elle n'est pas recréée en boucle", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    await makeLegacy(campaign.id, b.ids.A, mA.xiboMediaId!);
    b.mock.control({ type: "http", method: "POST", path: "/api/playlist", status: 422, body: '{"error":{"message":"refus"}}', contentType: "application/json" });
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    await runAll();
    const [migration] = (await b.handle.db.select().from(jobs)).filter((x) => x.payload[FORMAT_MIGRATION_KEY] === true);
    expect((await job(migration!.id)).status).toBe("failed");
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);
  });
});
