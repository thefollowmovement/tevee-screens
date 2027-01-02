// T22 tour 3 : une ligne de rapport SANS dossier n'est à nous que si son nom
// est EXACT (nom stable, repli `<nom>-<layoutId>` de cette ligne,
// `<nom>-ancien-<layoutId>`, nom exact de la playlist périmée) ; un client
// sans dossier ne reprend jamais un ancien layout sans nom exact ; une
// campagne terminée n'est pas reconstruite par le passage automatique.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { parisDayOf } from "@/server/campaigns/calendar";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, type XiboLayoutUsage } from "@/server/xibo";
import { campaignObjectPrefix, scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
import { findLegacyLayouts } from "./jobs/fullscreen-content";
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
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const ignoredLogged = (layoutId: number) =>
  b.logs.some((l) => l.level === "warn" && l.message.includes(`layout n° ${layoutId}`) && l.message.includes("pas à nous"));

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

/** Layout d'un autre client (B), au nom donné, dans le dossier de B, planifié sur l'écran de B. */
async function layoutOfB(name: string, displayGroupId: number) {
  const pain = await makeMedia(`Pain ${name.slice(-5)}`, b.ids.B);
  const folderB = folderOf(b.ids.B).id;
  const pl = await b.xibo.createPlaylist({ name: `B ${name}`, folderId: folderB });
  await b.xibo.assignMediaToPlaylist(pl.playlistId, { mediaIds: [pain.xiboMediaId!] });
  const created = await b.xibo.createFullscreenLayout({ id: pl.playlistId, type: "playlist" });
  await b.xibo.publishLayout(created.layoutId);
  const l = b.mock.state.layouts.get(created.layoutId)!;
  l.layout = name;
  l.folderId = folderB;
  const event = await b.xibo.createScheduleEvent({
    eventTypeId: 1,
    campaignId: l.campaignId,
    displayGroupIds: [displayGroupId],
    isPriority: 0,
    displayOrder: 0,
    syncTimezone: false,
    fromDt: "2026-12-01 00:00:00",
    toDt: "2027-12-01 00:00:00",
  });
  return { layout: l, eventId: event.eventId, folderId: folderB, name };
}

function expectBIntact(bl: Awaited<ReturnType<typeof layoutOfB>>) {
  const now = b.mock.state.layouts.get(bl.layout.layoutId);
  expect(now, "layout de B supprimé").toBeDefined();
  expect(now!.layout, "layout de B renommé").toBe(bl.name);
  expect(now!.folderId, "layout de B déplacé").toBe(bl.folderId);
  expect(b.mock.state.events.get(bl.eventId)?.campaignId, "passage de B retiré ou détourné").toBe(bl.layout.campaignId);
}

/** Rapport d'utilisation forcé : forme réelle (liste brute, X-Total-Count: 0). */
function usage(path: string, rows: Record<string, unknown>[]) {
  b.mock.control({
    type: "http",
    method: "GET",
    path,
    status: 200,
    body: JSON.stringify(rows),
    contentType: "application/json",
    headers: { "X-Total-Count": "0" },
  });
}

describe("T22 tour 3 — lignes SANS dossier : nom exact exigé", () => {
  let s1: typeof screens.$inferSelect;
  let s2: typeof screens.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
  });

  it("express : ligne sans dossier nommée `<stable>-xyz` dans le rapport de notre playlist → ni reprise, ni renommée, ni supprimée ; notée au journal", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    const name = expressLayoutName(broadcast.id);
    const [playlist] = playlistsNamed(name);
    const ours = [...b.mock.state.layouts.values()].find((l) => l.layout === name)!;
    const bl = await layoutOfB(`${name}-xyz`, s2.xiboDisplayGroupId!);
    const sansDossier = { layoutId: bl.layout.layoutId, layout: bl.name, campaignId: bl.layout.campaignId, publishedStatusId: 1 };
    // Seule notre ligne disparaît : la ligne sans dossier reste la seule candidate.
    usage(`/api/playlist/usage/layouts/${playlist!.playlistId}`, [sansDossier]);
    await b.xibo.deleteLayout(ours.layoutId);

    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "system", payload: { broadcastId: broadcast.id, syncRequests: 0 } })
      .returning();
    await runAll();
    expect((await job(j!.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect(ignoredLogged(bl.layout.layoutId)).toBe(true);
    // Un nouveau layout à nous a été créé (et c'est lui que vise notre événement).
    const mine = [...b.mock.state.layouts.values()].filter((l) => l.sourceId === playlist!.playlistId && l.layoutId !== bl.layout.layoutId);
    expect(mine).toHaveLength(1);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expectBIntact(bl);
  });

  it("campagne : ligne sans dossier nommée `tevee-campagne-<uuid>-autre` dans le rapport d'une playlist périmée → jamais supprimée ; notée au journal", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const form: CampaignFormInput = {
      name: "Soirée",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds: [m1.id],
      screenIds: [s1.id],
    } as CampaignFormInput;
    const { campaign } = await createCampaign(b.ctx.a, form, { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const row = await campaignRow(campaign.id);
    const ours = b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!;
    const playlist = b.mock.state.playlists.get(ours.sourceId)!;
    const bl = await layoutOfB(`${prefix}autre`, s2.xiboDisplayGroupId!);
    usage(`/api/playlist/usage/layouts/${playlist.playlistId}`, [
      { layoutId: ours.layoutId, layout: ours.layout, campaignId: ours.campaignId, publishedStatusId: 1, folderId: ours.folderId },
      { layoutId: bl.layout.layoutId, layout: bl.name, campaignId: bl.layout.campaignId, publishedStatusId: 1 },
    ]);
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(ours.layoutId)).toBe(false);
    expectBIntact(bl);
    expect(ignoredLogged(bl.layout.layoutId)).toBe(true);
  });
});

describe("T22 tour 3 — findLegacyLayouts : nom exact sans dossier, client sans dossier", () => {
  it("client SANS dossier : seules les lignes sans dossier au nom exact (`name`, `name-ancien-<son id>`) ; jamais un autre dossier", async () => {
    const name = "tevee-express-00000000-0000-0000-0000-000000000001";
    const rows: XiboLayoutUsage[] = [
      { layoutId: 11, layout: name },
      { layoutId: 12, layout: `${name}-ancien-12` },
      { layoutId: 13, layout: `${name}-ancien-99` },
      { layoutId: 14, layout: `${name}-xyz` },
      { layoutId: 15, layout: name, folderId: 7 },
      { layoutId: 16, layout: `${name}-ancien-16`, folderId: 7 },
    ];
    usage("/api/library/usage/layouts/*", rows as unknown as Record<string, unknown>[]);
    const warnings: string[] = [];
    const found = await findLegacyLayouts(b.xibo, {
      name,
      folderId: null,
      xiboMediaId: 1,
      exclude: new Set(),
      warn: (message) => warnings.push(message),
    });
    expect(found.map((l) => l.layoutId)).toEqual([11, 12]);
    for (const id of [13, 14, 15, 16]) expect(warnings.some((w) => w.includes(`layout n° ${id}`) && w.includes("pas à nous"))).toBe(true);
  });

  it("client AVEC dossier : dans son dossier `name-ancien-…` suffit ; sans dossier, nom exact seulement ; autre dossier jamais", async () => {
    const name = "tevee-express-00000000-0000-0000-0000-000000000002";
    usage("/api/library/usage/layouts/*", [
      { layoutId: 21, layout: `${name}-ancien-quelconque`, folderId: 5 },
      { layoutId: 22, layout: `${name}-ancien-quelconque` },
      { layoutId: 23, layout: `${name}-ancien-23` },
      { layoutId: 24, layout: name, folderId: 6 },
    ]);
    const found = await findLegacyLayouts(b.xibo, { name, folderId: 5, xiboMediaId: 1, exclude: new Set(), warn: () => {} });
    expect(found.map((l) => l.layoutId)).toEqual([21, 23]);
  });
});

describe("T22 tour 3 — passage automatique : jamais une campagne terminée", () => {
  it("date de fin passée (jour de Paris) → aucune tâche ; date de fin aujourd'hui → tâche", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m1 = await makeMedia("Café", b.ids.A);
    const form = {
      name: "Soirée",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds: [m1.id],
      screenIds: [s1.id],
    } as CampaignFormInput;
    const { campaign: over } = await createCampaign(b.ctx.a, form, { data, now: CAMPAIGN_NOW });
    const { campaign: lastDay } = await createCampaign(b.ctx.a, form, { data, now: CAMPAIGN_NOW });
    await runAll();
    const today = parisDayOf(b.deps.now());
    const yesterday = parisDayOf(new Date(b.deps.now().getTime() - 24 * HOUR));
    // Ancienne forme enregistrée (clé sans `playlist:`) ; dates posées directement.
    await b.handle.db.update(campaigns).set({ xiboContentKey: "500", startDate: "2026-01-01", endDate: yesterday }).where(eq(campaigns.id, over.id));
    await b.handle.db.update(campaigns).set({ xiboContentKey: "500", startDate: "2026-01-01", endDate: today }).where(eq(campaigns.id, lastDay.id));
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    const created = (await b.handle.db.select().from(jobs)).filter((x) => x.payload.formatMigration === true);
    expect(created.map((x) => x.payload.campaignId)).toEqual([lastDay.id]);
  });
});
