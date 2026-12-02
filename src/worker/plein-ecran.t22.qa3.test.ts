// QA T22 tour 3 : attaque des changements du tour 3 (commit 4887da1).
// - Ligne SANS dossier : prise seulement si son nom est EXACT (nom stable, ou
//   repli `<nom>-<layoutId de CETTE ligne>`, nom exact de la playlist périmée).
//   Cas attaqué : un objet sans dossier qui porte EXACTEMENT un nom de repli
//   de A, mais avec l'identifiant d'un AUTRE layout.
// - Ligne de préfixe sans dossier (GET /layout, GET /campaign) : ignorée.
// - Campagnes Xibo : dossier du client exigé (préfixe), dossier vérifié (nom `base`).
// - Passage automatique : jamais une campagne terminée (jour de Paris),
//   y compris autour de minuit et des changements d'heure.
// Xibo simulé, layouts plein écran CACHÉS de GET /layout (comme le vrai Xibo)
// sauf mention contraire.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, type XiboCampaign } from "@/server/xibo";
import { campaignObjectPrefix, contentSignature, scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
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
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const CAMPAIGN_NOW = new Date("2026-10-01T10:00:00Z");
type Screen = typeof screens.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const ignoredLogged = (what: string) => b.logs.some((l) => l.level === "warn" && l.message.includes(what) && l.message.includes("pas à nous"));

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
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

async function resync(type: "sync_express" | "sync_campaign", payload: Record<string, unknown>) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type, clientId: b.ids.A, createdByRole: "system", payload: { ...payload, syncRequests: 0 } })
    .returning();
  return j!;
}

/**
 * Layout d'un autre client (B), au nom donné, planifié sur l'écran de B.
 * `folderId: undefined` : layout SANS dossier (le simulé ne renvoie alors pas
 * de `folderId`). Nom posé directement dans l'état du simulé.
 */
async function layoutOfB(name: string, displayGroupId: number, folderId: number | undefined) {
  const pain = await makeMedia(`Pain ${name.slice(-6)}`, b.ids.B);
  const pl = await b.xibo.createPlaylist({ name: `B ${name}`, folderId: folderOf(b.ids.B).id });
  await b.xibo.assignMediaToPlaylist(pl.playlistId, { mediaIds: [pain.xiboMediaId!] });
  const created = await b.xibo.createFullscreenLayout({ id: pl.playlistId, type: "playlist" });
  await b.xibo.publishLayout(created.layoutId);
  const l = b.mock.state.layouts.get(created.layoutId)!;
  l.layout = name;
  (l as { folderId?: number }).folderId = folderId;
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
  return { layout: l, eventId: event.eventId, folderId, name };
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

/** Ligne de rapport SANS dossier. */
const rowNoFolder = (l: { layoutId: number; campaignId: number }, name: string) => ({
  layoutId: l.layoutId,
  layout: name,
  campaignId: l.campaignId,
  publishedStatusId: 1,
});

const form = (mediaIds: string[], screenIds: string[], dates?: { startDate: string; endDate: string | null }): CampaignFormInput =>
  ({
    name: "Soirée",
    frequency: "daily",
    allDay: true,
    startDate: dates?.startDate ?? "2026-12-01",
    endDate: dates?.endDate ?? "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
  }) as CampaignFormInput;

// =====================================================================================

describe("QA T22 tour 3 — ligne SANS dossier au nom de repli de A, mais avec l'identifiant d'un AUTRE layout", () => {
  let s1: Screen;
  let s2: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
  });

  it("express : notre layout supprimé, le rapport ne liste QUE le layout de B sans dossier nommé `<nom>-<id de notre ancien layout>` → ignoré (journal), nouveau layout de A, B intact à l'arrêt", async () => {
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
    // Nom de repli EXACT de notre ancien layout, porté par un layout de B (autre identifiant), sans dossier.
    const bl = await layoutOfB(`${name}-${ours.layoutId}`, s2.xiboDisplayGroupId!, undefined);
    expect(bl.layout.layoutId).not.toBe(ours.layoutId);
    await b.xibo.deleteLayout(ours.layoutId);
    usage(`/api/playlist/usage/layouts/${playlist!.playlistId}`, [rowNoFolder(bl.layout, bl.name)]);

    const j = await resync("sync_express", { broadcastId: broadcast.id });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect(ignoredLogged(`layout n° ${bl.layout.layoutId}`)).toBe(true);
    const mine = [...b.mock.state.layouts.values()].filter((l) => l.sourceId === playlist!.playlistId && l.layoutId !== bl.layout.layoutId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.folderId).toBe(folderOf(b.ids.A).id);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect(b.mock.state.layouts.has(mine[0]!.layoutId), "notre nouveau layout retiré à l'arrêt").toBe(false);
  });

  it("express (non-régression) : NOTRE layout listé SANS dossier avec SON nom de repli `<nom>-<son id>` → repris tel quel (aucun doublon, aucune écriture de layout), retiré à l'arrêt", async () => {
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
    ours.layout = `${name}-${ours.layoutId}`;
    usage(`/api/playlist/usage/layouts/${playlist!.playlistId}`, [rowNoFolder(ours, ours.layout)]);
    const before = b.mock.requests().length;

    const j = await resync("sync_express", { broadcastId: broadcast.id });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect([...b.mock.state.layouts.values()].filter((l) => l.sourceId === playlist!.playlistId)).toHaveLength(1);
    const writes = b.mock
      .requests()
      .slice(before)
      .filter((r) => r.method !== "GET" && /^\/api\/layout/.test(r.path));
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual([]);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(ours.layoutId)).toBe(false);
  });

  it("campagne : notre layout de design supprimé, le rapport ne liste QUE le layout de B sans dossier nommé `<base>-1-<autre id>` → jamais réutilisé ni planifié chez A ; suppression sans toucher B", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const row = await campaignRow(campaign.id);
    const designName = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}-1`;
    const ours = b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!;
    expect(ours.layout).toBe(designName);
    const [playlist] = playlistsNamed(designName);
    const bl = await layoutOfB(`${designName}-${ours.layoutId}`, s2.xiboDisplayGroupId!, undefined);
    await b.xibo.deleteLayout(ours.layoutId);
    usage(`/api/playlist/usage/layouts/${playlist!.playlistId}`, [rowNoFolder(bl.layout, bl.name)]);

    const j = await resync("sync_campaign", { campaignId: campaign.id });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect(ignoredLogged(`layout n° ${bl.layout.layoutId}`)).toBe(true);
    const after = await campaignRow(campaign.id);
    expect(after.xiboLayoutIds).not.toContain(bl.layout.layoutId);
    const xc = b.mock.state.campaigns.get(after.xiboCampaignId!)!;
    expect(xc.layoutIds).not.toContain(bl.layout.layoutId);

    b.mock.clearFaults();
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expectBIntact(bl);
  });

  it("changement de designs : le rapport de la playlist PÉRIMÉE liste notre ancien layout et le layout de B, tous deux SANS dossier ; B porte `<nom périmé>-<id de notre ancien layout>` → seul le nôtre est retiré", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const staleName = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}-1`;
    const [stale] = playlistsNamed(staleName);
    const oldLayout = b.mock.state.layouts.get((await campaignRow(campaign.id)).xiboLayoutIds[0]!)!;
    const bl = await layoutOfB(`${staleName}-${oldLayout.layoutId}`, s2.xiboDisplayGroupId!, undefined);
    // Notre ancien layout : nom de repli de SA ligne, sans dossier → à nous.
    oldLayout.layout = `${staleName}-${oldLayout.layoutId}`;
    usage(`/api/playlist/usage/layouts/${stale!.playlistId}`, [rowNoFolder(oldLayout, oldLayout.layout), rowNoFolder(bl.layout, bl.name)]);
    // Ancien layout « oublié » par la base (pas de raccourci par les identifiants enregistrés).
    await b.handle.db.update(campaigns).set({ xiboLayoutIds: [] }).where(eq(campaigns.id, campaign.id));

    const { job: upd } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(oldLayout.layoutId), "notre ancien layout (nom de repli exact, sans dossier) retiré").toBe(false);
    expect(b.mock.state.playlists.has(stale!.playlistId)).toBe(false);
    expectBIntact(bl);
    expect(ignoredLogged(`layout n° ${bl.layout.layoutId}`)).toBe(true);
  });
});

// =====================================================================================

describe("QA T22 tour 3 — objets retrouvés par PRÉFIXE sans dossier (GET /layout, GET /campaign)", () => {
  let s1: Screen;
  let s2: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  });

  it("layout de B SANS dossier nommé `tevee-campagne-<uuid de A>-zzz`, visible par GET /layout : ni le changement de designs ni la suppression ne le touchent (journal)", async () => {
    b.mock.state.hideFullscreenLayouts = false;
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const bl = await layoutOfB(`${prefix}zzzzzzzzzz-1`, s2.xiboDisplayGroupId!, undefined);
    const listed = await b.xibo.listLayouts({ layout: prefix });
    const seen = listed.find((l) => l.layoutId === bl.layout.layoutId);
    expect(seen, "le layout de B est bien visible par GET /layout").toBeDefined();
    expect(seen!.folderId, "et sans dossier").toBeUndefined();

    const { job: upd } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect(ignoredLogged(`layout n° ${bl.layout.layoutId}`)).toBe(true);

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expectBIntact(bl);
    expect([...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(prefix) && l.folderId === folderOf(b.ids.A).id)).toEqual([]);
  });

  it("campagne Xibo SANS dossier au préfixe `tevee-campagne-<uuid de A>-`, avec un passage sur l'écran de B : ni la campagne ni son passage ne sont supprimés (journal)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const bl = await layoutOfB("Menu B", s2.xiboDisplayGroupId!, folderOf(b.ids.B).id);
    const xc = await b.xibo.createCampaign({ name: `${prefix}zzzzzzzzzz`, folderId: folderOf(b.ids.B).id, layoutIds: [bl.layout.layoutId] });
    const ev = await b.xibo.createScheduleEvent({
      eventTypeId: 1,
      campaignId: xc.campaignId,
      displayGroupIds: [s2.xiboDisplayGroupId!],
      isPriority: 0,
      displayOrder: 0,
      syncTimezone: false,
      fromDt: "2026-12-01 00:00:00",
      toDt: "2027-12-01 00:00:00",
    });
    // GET /campaign ne donne pas de dossier pour cette campagne.
    const real = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (filter) =>
      (await real(filter)).map((x): XiboCampaign => {
        if (x.campaignId !== xc.campaignId) return x;
        const copy: Partial<XiboCampaign> = { ...x };
        delete copy.folderId;
        return copy as XiboCampaign;
      }),
    );

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(xc.campaignId), "campagne Xibo sans dossier supprimée").toBe(true);
    expect(b.mock.state.events.has(ev.eventId), "passage de B retiré").toBe(true);
    expect(ignoredLogged(`campagne Xibo n° ${xc.campaignId}`)).toBe(true);
    expectBIntact(bl);
  });

  it("campagne Xibo rangée chez B au nom EXACT `base` de A (créée avant le premier passage) : jamais réutilisée ; A a sa propre campagne Xibo dans son dossier ; suppression sans toucher B", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign, job: j } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const base = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    const bl = await layoutOfB("Menu B", s2.xiboDisplayGroupId!, folderOf(b.ids.B).id);
    const xcB = await b.xibo.createCampaign({ name: base, folderId: folderOf(b.ids.B).id, layoutIds: [bl.layout.layoutId] });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const row = await campaignRow(campaign.id);
    expect(row.xiboCampaignId).not.toBe(xcB.campaignId);
    const xcA = b.mock.state.campaigns.get(row.xiboCampaignId!)!;
    expect(xcA.folderId).toBe(folderOf(b.ids.A).id);
    expect(xcA.layoutIds).toEqual(row.xiboLayoutIds);
    expect(b.mock.state.campaigns.get(xcB.campaignId)!.layoutIds).toEqual([bl.layout.layoutId]);
    for (const e of [...b.mock.state.events.values()].filter((e) => e.campaignId === xcB.campaignId)) {
      throw new Error(`passage n° ${e.eventId} planifié sur la campagne Xibo de B`);
    }

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(xcB.campaignId), "campagne Xibo de B supprimée").toBe(true);
    expect(b.mock.state.campaigns.has(xcA.campaignId)).toBe(false);
    expectBIntact(bl);
  });

  it("non-régression : une ANCIENNE campagne Xibo de A (préfixe, dossier de A) avec un passage non enregistré est bien retirée à la suppression", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const old = await b.xibo.createCampaign({ name: `${prefix}0000000000`, folderId: folderOf(b.ids.A).id, layoutIds: [] });
    const ev = await b.xibo.createScheduleEvent({
      eventTypeId: 1,
      campaignId: old.campaignId,
      displayGroupIds: [s1.xiboDisplayGroupId!],
      isPriority: 0,
      displayOrder: 0,
      syncTimezone: false,
      fromDt: "2026-12-01 00:00:00",
      toDt: "2027-12-01 00:00:00",
    });
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old.campaignId), "ancienne campagne Xibo de A gardée").toBe(false);
    expect(b.mock.state.events.has(ev.eventId), "passage non enregistré de A gardé").toBe(false);
  });
});

// =====================================================================================

describe("QA T22 tour 3 — passage automatique : fin de campagne, minuit et changements d'heure (Europe/Paris)", () => {
  let ids: Record<string, string>;
  const ends = {
    veille: "2026-03-29",
    lendemain: "2026-03-30",
    octobre: "2026-10-25",
    octobreLendemain: "2026-10-26",
    sansFin: null,
  } as const;

  beforeEach(async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m1 = await makeMedia("Café", b.ids.A);
    ids = {};
    for (const key of Object.keys(ends)) {
      const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
      ids[key] = campaign.id;
    }
    await runAll();
    for (const [key, endDate] of Object.entries(ends)) {
      await b.handle.db
        .update(campaigns)
        .set({ xiboContentKey: "500", startDate: "2026-01-01", endDate })
        .where(eq(campaigns.id, ids[key]!));
    }
  });

  /** Campagnes qui reçoivent une tâche de passage à l'instant `now` (tâches retirées ensuite). */
  async function dueAt(now: string): Promise<string[]> {
    await scheduleCampaignFormatMigrations({ db: b.deps.db, now: () => new Date(now) });
    const created = (await b.handle.db.select().from(jobs)).filter((x) => x.payload.formatMigration === true);
    await b.handle.db.delete(jobs).where(sql`${jobs.payload} ->> 'formatMigration' = 'true'`);
    const byId = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    return created.map((x) => byId[x.payload.campaignId as string]!).sort();
  }

  it("29 mars 2026 (passage à l'heure d'été) : à 23:59 heure de Paris, la campagne qui finit ce jour est encore passée ; à 00:30 le 30 (22:30 UTC le 29), elle ne l'est plus", async () => {
    expect(await dueAt("2026-03-29T21:59:00Z")).toEqual(["lendemain", "octobre", "octobreLendemain", "sansFin", "veille"].sort());
    expect(await dueAt("2026-03-29T22:30:00Z")).toEqual(["lendemain", "octobre", "octobreLendemain", "sansFin"].sort());
  });

  it("29 mars 2026, pendant l'heure sautée (01:00 UTC = 03:00 Paris) : jour de Paris = 29", async () => {
    expect(await dueAt("2026-03-29T01:00:00Z")).toContain("veille");
  });

  it("25 octobre 2026 (retour à l'heure d'hiver) : heure répétée 02:30 (deux fois) → toujours le 25 ; 23:59:59 Paris (22:59:59 UTC) → le 25 ; 00:00 Paris le 26 (23:00 UTC) → finie", async () => {
    expect(await dueAt("2026-10-25T00:30:00Z")).toContain("octobre");
    expect(await dueAt("2026-10-25T01:30:00Z")).toContain("octobre");
    expect(await dueAt("2026-10-25T22:59:59Z")).toEqual(["octobre", "octobreLendemain", "sansFin"].sort());
    expect(await dueAt("2026-10-25T23:00:00Z")).toEqual(["octobreLendemain", "sansFin"].sort());
  });

  it("une campagne pas encore commencée (début dans le futur) est passée ; sans date de fin, toujours", async () => {
    await b.handle.db.update(campaigns).set({ startDate: "2027-06-01", endDate: "2027-06-30" }).where(eq(campaigns.id, ids.veille!));
    expect(await dueAt("2026-12-02T10:00:00Z")).toEqual(["sansFin", "veille"].sort());
  });
});

// =====================================================================================

describe("QA T22 tour 3 — layout de design supprimé à la main : la campagne Xibo réutilisée diffuse-t-elle le nouveau ?", () => {
  // DÉFAUT NON BLOQUANT, ANTÉRIEUR À T22 (même logique sur `develop` :
  // `ensureContent` de src/worker/jobs/campaign.ts réutilise la campagne Xibo
  // au nom `base` sans vérifier qu'elle contient les layouts du contenu). Un
  // layout de design supprimé à la main dans Xibo est reconstruit, mais Xibo a
  // retiré l'ancien de la campagne Xibo et le nouveau n'y est jamais ajouté :
  // la campagne Xibo est VIDE, la tâche dit « réussi », les écrans n'affichent
  // pas la campagne. Le passage automatique T22 n'est pas touché (nouvelle
  // signature → nouvelle campagne Xibo). À corriger dans un ticket dédié
  // (ajouter les layouts manquants à la campagne Xibo réutilisée, ou en
  // recréer une) ; ce test passera alors en `it`.
  it.fails("après la reconstruction, la campagne Xibo enregistrée contient le NOUVEAU layout (sinon les écrans n'affichent rien)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const before = await campaignRow(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    const j = await resync("sync_campaign", { campaignId: campaign.id });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = await campaignRow(campaign.id);
    expect(after.xiboLayoutIds[0]).not.toBe(before.xiboLayoutIds[0]);
    const xc = b.mock.state.campaigns.get(after.xiboCampaignId!)!;
    expect(xc.layoutIds).toEqual(after.xiboLayoutIds);
  });
});
