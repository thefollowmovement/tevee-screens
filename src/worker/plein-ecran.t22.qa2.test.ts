// QA T22 tour 2 : attaque de la correction d'isolation des lignes du rapport
// d'utilisation, du passage automatique des anciennes campagnes, des noms
// uniques et rejeu de la forme RÉELLE du rapport (Xibo 4.5.6, X-Total-Count: 0).
// Xibo simulé, layouts plein écran CACHÉS de GET /layout (comme le vrai Xibo)
// sauf mention contraire.
//
// Règle attaquée : on n'agit (réutiliser, renommer, déplacer, planifier,
// supprimer, retirer des passages) que sur un layout « à nous » : nom attendu
// ET dossier du client s'il est indiqué (ou créé par la même tâche).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, clients, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName } from "@/server/xibo";
import { campaignObjectPrefix, contentSignature, FORMAT_MIGRATION_KEY, scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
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
type Screen = typeof screens.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const playlistsStarting = (prefix: string) => [...b.mock.state.playlists.values()].filter((p) => p.name.startsWith(prefix));
const requests = (from: number, method: string, path: RegExp) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === method && path.test(r.path));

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

async function resyncExpress(broadcastId: string, clientId = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_express", clientId, createdByRole: "system", payload: { broadcastId, syncRequests: 0 } })
    .returning();
  return j!;
}

async function resyncCampaign(campaignId: string, clientId = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  return j!;
}

/**
 * Layout plein écran d'un AUTRE client (B), dans le dossier `folderId`,
 * planifié sur l'écran de B. Nom posé directement dans l'état du simulé (le
 * simulé refuse deux layouts du même nom au renommage, or on veut parfois un
 * homonyme exact du nôtre).
 */
async function layoutOfB(name: string, folderId: number, displayGroupId: number) {
  const pain = await makeMedia(`Pain ${name.slice(-6)}`, b.ids.B);
  const pl = await b.xibo.createPlaylist({ name: `B ${name}`, folderId });
  await b.xibo.assignMediaToPlaylist(pl.playlistId, { mediaIds: [pain.xiboMediaId!] });
  const created = await b.xibo.createFullscreenLayout({ id: pl.playlistId, type: "playlist" });
  await b.xibo.publishLayout(created.layoutId);
  const l = [...b.mock.state.layouts.values()].find((x) => x.campaignId === created.campaignId)!;
  l.layout = name;
  l.folderId = folderId;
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
  const snapshot = { ...l, regions: [...l.regions] };
  return { layout: l, playlistId: pl.playlistId, eventId: event.eventId, snapshot };
}

/** B intact : layout (nom, dossier, état), passage (campagne visée, écrans) et playlist. */
function expectBIntact(bl: Awaited<ReturnType<typeof layoutOfB>>, displayGroupId: number) {
  const now = b.mock.state.layouts.get(bl.layout.layoutId);
  expect(now, "layout de B supprimé").toBeDefined();
  expect(now!.layout, "layout de B renommé").toBe(bl.snapshot.layout);
  expect(now!.folderId, "layout de B déplacé").toBe(bl.snapshot.folderId);
  expect(now!.publishedStatusId).toBe(bl.snapshot.publishedStatusId);
  const ev = b.mock.state.events.get(bl.eventId);
  expect(ev, "passage de B supprimé").toBeDefined();
  expect(ev!.campaignId).toBe(bl.layout.campaignId);
  expect(ev!.displayGroupIds).toEqual([displayGroupId]);
  expect(b.mock.state.playlists.has(bl.playlistId), "playlist de B supprimée").toBe(true);
}

// --- Forme RÉELLE d'une ligne du rapport (Xibo 4.5.6, relevé de Mehdi) -----------
const LIGNE_REELLE = JSON.parse(
  '{"layoutId":289,"ownerId":1,"campaignId":64,"parentId":null,"publishedStatusId":1,"publishedStatus":"Published","publishedDate":null,"backgroundImageId":null,"schemaVersion":4,"layout":"tevee-ecran-26c929e4-9adb-4a81-a261-39d8f4f1f2ad","description":null,"backgroundColor":"#000000","createdDt":"2026-12-01 15:29:58","modifiedDt":"2026-12-02 11:13:50","status":1,"retired":0,"backgroundzIndex":0,"width":1920,"height":1080,"orientation":"landscape","displayOrder":null,"duration":25,"statusMessage":null,"enableStat":0,"autoApplyTransitions":0,"code":null,"isLocked":null,"regions":[],"tags":[],"drawers":[],"actions":[],"permissions":[],"campaigns":[],"owner":"xibo_admin","groupsWithPermissions":null,"groupsWithPermissionsList":[],"folderName":"tevee-client-829f9c5c","folderId":2,"permissionsFolderId":1,"campaignType":"playlist","previewUrl":"http://xibo.example.com/preview/layout/preview/289?jwt=retire"}',
) as Record<string, unknown>;

/** Ligne réelle avec nos valeurs ; `undefined` retire la clé (champ absent). */
function ligneReelle(v: { layoutId: number; layout?: string; campaignId?: number; publishedStatusId?: number; folderId?: number }) {
  const o: Record<string, unknown> = { ...LIGNE_REELLE, previewUrl: `http://xibo.example.com/preview/layout/preview/${v.layoutId}?jwt=retire` };
  for (const k of ["layoutId", "layout", "campaignId", "publishedStatusId", "folderId"] as const) {
    if (v[k] === undefined) delete o[k];
    else o[k] = v[k];
  }
  return o;
}

/** Rapport d'utilisation forcé (octets de la forme réelle, X-Total-Count: 0 malgré les lignes). */
function rapport(path: string, lignes: Record<string, unknown>[]) {
  b.mock.control({
    type: "http",
    method: "GET",
    path,
    status: 200,
    body: JSON.stringify(lignes),
    contentType: "application/json",
    headers: { "X-Total-Count": "0" },
  });
}

const ligneDe = (l: { layoutId: number; layout: string; campaignId: number; folderId: number }) =>
  ligneReelle({ layoutId: l.layoutId, layout: l.layout, campaignId: l.campaignId, publishedStatusId: 1, folderId: l.folderId });

// =====================================================================================
describe("QA T22 tour 2 — diffusion express : lignes du rapport qui ne sont PAS à nous", () => {
  let s1: Screen;
  let s2: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
  });

  async function launched() {
    const promo = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const name = expressLayoutName(broadcast.id);
    const [layout] = layoutsNamed(name);
    const [playlist] = playlistsNamed(name);
    return { promo, broadcast, name, layout: layout!, playlist: playlist!, eventId: (await broadcastRow(broadcast.id)).xiboEventId! };
  }

  /** Rejoue un 2e passage puis l'arrêt avec la ligne de B dans le rapport de NOTRE playlist. */
  async function attaque(make: (ctx: Awaited<ReturnType<typeof launched>>) => Promise<{ bl: Awaited<ReturnType<typeof layoutOfB>>; ligne: Record<string, unknown> }>) {
    const ctx = await launched();
    const { bl, ligne } = await make(ctx);
    rapport(`/api/playlist/usage/layouts/${ctx.playlist.playlistId}`, [ligneDe(ctx.layout), ligne]);

    const j = await resyncExpress(ctx.broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expectBIntact(bl, s2.xiboDisplayGroupId!);
    // Notre événement vise toujours NOTRE layout, jamais celui de B, et seulement notre écran.
    const ev = b.mock.state.events.get(ctx.eventId)!;
    expect(ev.campaignId).toBe(ctx.layout.campaignId);
    expect(ev.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === bl.layout.campaignId).map((e) => e.eventId)).toEqual([bl.eventId]);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, ctx.broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expectBIntact(bl, s2.xiboDisplayGroupId!);
    // Notre contenu, lui, est bien retiré.
    expect(b.mock.state.layouts.has(ctx.layout.layoutId)).toBe(false);
    expect(b.mock.state.playlists.has(ctx.playlist.playlistId)).toBe(false);
    expect(b.mock.state.events.has(ctx.eventId)).toBe(false);
    return { ctx, bl };
  }

  it("ligne au BON nom (`tevee-express-<id de A>`) mais dans le dossier de B : ni réutilisée, ni renommée, ni déplacée, ni supprimée", async () => {
    const { bl } = await attaque(async (ctx) => {
      const bl = await layoutOfB(ctx.name, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneDe(bl.layout) };
    });
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`layout n° ${bl.layout.layoutId}`) && l.message.includes("pas à nous"))).toBe(true);
  });

  it("ligne SANS dossier au nom proche `tevee-express-<id>x` : ignorée", async () => {
    await attaque(async (ctx) => {
      const bl = await layoutOfB(`${ctx.name}x`, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneReelle({ layoutId: bl.layout.layoutId, layout: bl.layout.layout, campaignId: bl.layout.campaignId, publishedStatusId: 1 }) };
    });
  });

  it("ligne SANS dossier au nom proche `tevee-express-<id>_ancien` (pas de « - ») : ignorée", async () => {
    await attaque(async (ctx) => {
      const bl = await layoutOfB(`${ctx.name}_ancien`, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneReelle({ layoutId: bl.layout.layoutId, layout: bl.layout.layout, campaignId: bl.layout.campaignId, publishedStatusId: 1 }) };
    });
  });

  it("ligne au nom `tevee-express-<id>-ancien-<n>` mais dans le dossier de B : ignorée", async () => {
    await attaque(async (ctx) => {
      const bl = await layoutOfB(`${ctx.name}-ancien-7`, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneDe(bl.layout) };
    });
  });

  it("ligne SANS nom (layout de B caché de GET /layout) : ignorée", async () => {
    await attaque(async () => {
      const bl = await layoutOfB("Menu B", folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneReelle({ layoutId: bl.layout.layoutId, campaignId: bl.layout.campaignId, publishedStatusId: 1 }) };
    });
  });

  // T29 : titre corrigé. Depuis T23, une ligne sans nom n'est plus relue par
  // GET /layout : elle est ignorée d'office, même si le layout y est visible.
  it("ligne SANS nom NI dossier, layout de B même visible par GET /layout (dossier de B) : ignorée sans relecture", async () => {
    b.mock.state.hideFullscreenLayouts = false;
    await attaque(async (ctx) => {
      // Même nom que le nôtre, mais dans le dossier de B : seule la relecture le trahit.
      const bl = await layoutOfB(ctx.name, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
      return { bl, ligne: ligneReelle({ layoutId: bl.layout.layoutId, campaignId: bl.layout.campaignId, publishedStatusId: 1 }) };
    });
  });

  it("ligne SANS dossier qui désigne la VRAIE diffusion express d'un autre client (`tevee-express-<id de B>`) : la diffusion de B reste entière", async () => {
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    const { broadcast: bb, job: jb } = await createExpressBroadcast(
      b.ctx.b,
      { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(jb.id)).status).toBe("succeeded");
    const nameB = expressLayoutName(bb.id);
    const [layoutB] = layoutsNamed(nameB);
    const [playlistB] = playlistsNamed(nameB);
    const eventB = (await broadcastRow(bb.id)).xiboEventId!;

    const ctx = await launched();
    rapport(`/api/playlist/usage/layouts/${ctx.playlist.playlistId}`, [
      ligneDe(ctx.layout),
      ligneReelle({ layoutId: layoutB!.layoutId, layout: nameB, campaignId: layoutB!.campaignId, publishedStatusId: 1 }),
    ]);
    const j = await resyncExpress(ctx.broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, ctx.broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");

    // B : layout, playlist, événement, nom, dossier : rien n'a bougé.
    const lb = b.mock.state.layouts.get(layoutB!.layoutId);
    expect(lb?.layout).toBe(nameB);
    expect(lb?.folderId).toBe(folderOf(b.ids.B).id);
    expect(b.mock.state.playlists.has(playlistB!.playlistId)).toBe(true);
    expect(b.mock.state.events.get(eventB)?.campaignId).toBe(layoutB!.campaignId);
    expect(b.mock.state.events.get(eventB)?.displayGroupIds).toEqual([s2.xiboDisplayGroupId]);
    expect((await broadcastRow(bb.id)).status).toBe("active");
  });

  it("rapport du MÉDIA qui liste un layout de B au nom exact de notre diffusion (dossier de B) : jamais pris pour un ancien layout (ni renommé « -ancien- », ni retiré)", async () => {
    const ctx = await launched();
    const bl = await layoutOfB(ctx.name, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    rapport(`/api/library/usage/layouts/${ctx.promo.xiboMediaId}`, [ligneDe(ctx.layout), ligneDe(bl.layout)]);
    const from = b.mock.requests().length;
    const j = await resyncExpress(ctx.broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(requests(from, "PUT", new RegExp(`^/api/layout/${bl.layout.layoutId}$`))).toEqual([]);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, ctx.broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });

  it("notre layout supprimé à la main, le rapport ne liste QUE l'homonyme exact de B (dossier de B) : un nouveau layout est créé chez A (nom de repli, car B occupe le nom), B intact ; passage suivant sans écriture ; arrêt sans toucher B", async () => {
    const ctx = await launched();
    await b.xibo.deleteLayout(ctx.layout.layoutId);
    const bl = await layoutOfB(ctx.name, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    // Rapport réel (pas forcé) : le simulé liste les layouts qui diffusent la playlist.
    rapport(`/api/playlist/usage/layouts/${ctx.playlist.playlistId}`, [ligneDe(bl.layout)]);
    const j = await resyncExpress(ctx.broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expectBIntact(bl, s2.xiboDisplayGroupId!);
    const ours = [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === ctx.playlist.playlistId);
    expect(ours).toHaveLength(1);
    expect(ours[0]!.folderId).toBe(folderOf(b.ids.A).id);
    expect(ours[0]!.layout.startsWith(`${ctx.name}-`)).toBe(true);
    const ev = b.mock.state.events.get((await broadcastRow(ctx.broadcast.id)).xiboEventId!)!;
    expect(ev.campaignId).toBe(ours[0]!.campaignId);
    expect(ev.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);

    // Passage suivant, rapport réel du simulé (notre layout + rien d'autre) : rien d'écrit.
    b.mock.clearFaults();
    const from = b.mock.requests().length;
    const j2 = await resyncExpress(ctx.broadcast.id);
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(requests(from, "POST", /^\/api\/(layout\/fullscreen|playlist)$/)).toEqual([]);
    expect(requests(from, "PUT", /^\/api\/layout\/\d+$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, ctx.broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(ours[0]!.layoutId)).toBe(false);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });
});

// =====================================================================================
describe("QA T22 tour 2 — campagne : objets d'un autre client qui portent NOTRE préfixe", () => {
  let s1: Screen;
  let s2: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
  });

  const form = (mediaIds: string[], screenIds: string[]): CampaignFormInput =>
    ({
      name: "Soirée",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds,
      screenIds,
    }) as CampaignFormInput;

  it("layout de B nommé `tevee-campagne-<uuid de A>-…` dans le dossier de B, visible par GET /layout ET listé par le rapport d'une de nos playlists périmées : ni le changement de designs ni la suppression ne le touchent", async () => {
    b.mock.state.hideFullscreenLayouts = false;
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const { campaign, job: j } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const prefix = campaignObjectPrefix(campaign.id);
    const bl = await layoutOfB(`${prefix}zzzzzzzzzz-1`, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    const [oldPlaylist] = playlistsStarting(prefix);
    const oldLayout = b.mock.state.layouts.get((await campaignRow(campaign.id))!.xiboLayoutIds[0]!)!;
    rapport(`/api/playlist/usage/layouts/${oldPlaylist!.playlistId}`, [ligneDe(oldLayout), ligneDe(bl.layout)]);

    const { job: upd } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(oldLayout.layoutId), "ancien layout de A retiré").toBe(false);
    expectBIntact(bl, s2.xiboDisplayGroupId!);

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(playlistsStarting(prefix)).toEqual([]);
    expect([...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(prefix) && l.folderId === folderOf(b.ids.A).id)).toEqual([]);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });

  it("le rapport de notre playlist de design ne liste QUE l'homonyme exact `<base>-1` de B (dossier de B) : jamais réutilisé ni planifié chez A ; nouveau layout de A (nom de repli) ; suppression sans toucher B", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const row = (await campaignRow(campaign.id))!;
    const ourLayout = b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!;
    const designName = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}-1`;
    expect(ourLayout.layout).toBe(designName);
    const [ourPlaylist] = playlistsNamed(designName);
    await b.xibo.deleteLayout(ourLayout.layoutId);
    const bl = await layoutOfB(designName, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    rapport(`/api/playlist/usage/layouts/${ourPlaylist!.playlistId}`, [ligneDe(bl.layout)]);

    const j = await resyncCampaign(campaign.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expectBIntact(bl, s2.xiboDisplayGroupId!);
    const after = (await campaignRow(campaign.id))!;
    expect(after.xiboLayoutIds).not.toContain(bl.layout.layoutId);
    const newLayout = b.mock.state.layouts.get(after.xiboLayoutIds[0]!)!;
    expect(newLayout.sourceId).toBe(ourPlaylist!.playlistId);
    expect(newLayout.folderId).toBe(folderOf(b.ids.A).id);
    expect(newLayout.layout.startsWith(`${designName}-`)).toBe(true);
    // Les passages de A ne visent que le contenu de A, sur l'écran de A.
    const xc = b.mock.state.campaigns.get(after.xiboCampaignId!)!;
    expect(xc.layoutIds).not.toContain(bl.layout.layoutId);
    for (const e of [...b.mock.state.events.values()].filter((e) => e.campaignId === after.xiboCampaignId)) {
      expect(e.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    }

    b.mock.clearFaults();
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(newLayout.layoutId)).toBe(false);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });

  // DÉFAUT NON BLOQUANT, ANTÉRIEUR À T22 (déjà sur `develop`, `allXiboCampaignIds`
  // de src/worker/jobs/campaign.ts, inchangé par T22) : les campagnes Xibo
  // (non propres à un layout) sont retrouvées par leur préfixe de nom SANS
  // vérifier le dossier du client. Une campagne Xibo rangée chez B qui porte le
  // préfixe `tevee-campagne-<uuid de A>-` est supprimée par la suppression de la
  // campagne de A. Risque faible (l'uuid n'est connu que de Tevee), même règle
  // que les layouts à appliquer (T23). CORRIGÉ (T22 tour 3) : dossier du client
  // exigé pour une campagne Xibo retrouvée par préfixe → `it`.
  it("campagne Xibo rangée chez B au préfixe `tevee-campagne-<uuid de A>-` : la suppression de la campagne de A ne la supprime pas", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const xc = await b.xibo.createCampaign({ name: `${campaignObjectPrefix(campaign.id)}zzzzzzzzzz`, folderId: folderOf(b.ids.B).id, layoutIds: [] });
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(xc.campaignId), "campagne Xibo de B supprimée").toBe(true);
  });

  it("ligne SANS nom dans le rapport d'une playlist périmée (layout de B caché) : ignorée à la suppression", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([m1.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const [pl] = playlistsStarting(prefix);
    const ours = b.mock.state.layouts.get((await campaignRow(campaign.id))!.xiboLayoutIds[0]!)!;
    const bl = await layoutOfB("Menu B", folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    rapport(`/api/playlist/usage/layouts/${pl!.playlistId}`, [
      ligneDe(ours),
      ligneReelle({ layoutId: bl.layout.layoutId, campaignId: bl.layout.campaignId, publishedStatusId: 1 }),
    ]);
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(ours.layoutId)).toBe(false);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });
});

// =====================================================================================
describe("QA T22 tour 2 — passage automatique des anciennes campagnes", () => {
  // T38 : worker et base à la date des campagnes (sinon elles sont terminées dès 2027, donc jamais migrées).
  beforeEach(() => b.shift(CAMPAIGN_NOW.getTime() - Date.now()));

  const form = (mediaIds: string[], screenIds: string[]): CampaignFormInput =>
    ({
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
    }) as CampaignFormInput;

  /** État d'avant T22 (layout type=media, clé sans forme), mêmes événements. */
  async function makeLegacy(campaignId: string, clientId: string, xiboMediaId: number) {
    const current = (await campaignRow(campaignId))!;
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
    for (const p of playlistsStarting(prefix)) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacyCampaign.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(xiboMediaId) })
      .where(eq(campaigns.id, campaignId));
    return { eventIds, legacyLayout, legacyCampaign };
  }

  const migrationJobs = async () => (await b.handle.db.select().from(jobs)).filter((x) => x.payload[FORMAT_MIGRATION_KEY] === true);

  it("2 clients : active / en pause / en suppression / déjà migrée chez A, active chez B (client désactivé) : seules les actives à l'ancienne forme, chacune pour SON client ; objets dans le bon dossier ; une seule fois", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Pain", b.ids.B);
    const { campaign: active } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: paused } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: deleting } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: migrated } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    const { campaign: cB } = await createCampaign(b.ctx.b, form([mB.id], [s2.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const legacyA = await makeLegacy(active.id, b.ids.A, mA.xiboMediaId!);
    await makeLegacy(paused.id, b.ids.A, mA.xiboMediaId!);
    await makeLegacy(deleting.id, b.ids.A, mA.xiboMediaId!);
    const legacyB = await makeLegacy(cB.id, b.ids.B, mB.xiboMediaId!);
    await pauseCampaign(b.ctx.a, paused.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    // « En suppression » sans tâche active (tâche de suppression pas encore créée / déjà finie en échec).
    await b.handle.db.update(campaigns).set({ deletingAt: CAMPAIGN_NOW }).where(eq(campaigns.id, deleting.id));
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.B));

    const created = await scheduleCampaignFormatMigrations(b.deps);
    const mj = await migrationJobs();
    expect(created).toBe(mj.length);
    // Jamais au nom d'un autre client : chaque tâche porte le client de SA campagne.
    for (const x of mj) {
      const c = (await campaignRow(String(x.payload.campaignId)))!;
      expect(x.clientId).toBe(c.clientId);
      expect(x.createdByRole).toBe("system");
    }
    const ids = mj.map((x) => x.payload.campaignId);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(paused.id);
    expect(ids).not.toContain(deleting.id);
    expect(ids).not.toContain(migrated.id);
    expect(ids.filter((id) => id === active.id)).toHaveLength(1);

    await runAll();
    const rowA = (await campaignRow(active.id))!;
    expect(rowA.xiboContentKey!.startsWith("playlist:")).toBe(true);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === rowA.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(
      [...legacyA.eventIds].sort(),
    );
    for (const l of [...b.mock.state.layouts.values()].filter((x) => x.layout.startsWith(campaignObjectPrefix(active.id)))) {
      expect(l.folderId).toBe(folderOf(b.ids.A).id);
    }
    // B (désactivé) : soit laissé tel quel, soit passé au plein écran DANS SON dossier ; jamais touché par A.
    const rowB = (await campaignRow(cB.id))!;
    if (rowB.xiboContentKey!.startsWith("playlist:")) {
      for (const l of [...b.mock.state.layouts.values()].filter((x) => x.layout.startsWith(campaignObjectPrefix(cB.id)))) {
        expect(l.folderId).toBe(folderOf(b.ids.B).id);
      }
    } else {
      expect(b.mock.state.layouts.has(legacyB.legacyLayout.layoutId)).toBe(true);
      expect([...b.mock.state.events.values()].filter((e) => e.campaignId === legacyB.legacyCampaign.campaignId).map((e) => e.eventId).sort()).toEqual(
        [...legacyB.eventIds].sort(),
      );
    }
    // En pause / en suppression : ancien contenu non reconstruit par un passage automatique.
    expect((await campaignRow(paused.id))!.xiboContentKey).not.toMatch(/^playlist:/);
    // Une seule fois.
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);
    expect((await migrationJobs()).length).toBe(mj.length);
  });

  it("une tâche FORGÉE d'un autre client (client B, campagne de A, marqueur de passage) ne bloque pas le passage de la campagne de A, et aucune tâche n'est créée pour B", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    await makeLegacy(campaign.id, b.ids.A, mA.xiboMediaId!);
    await b.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: b.ids.B,
      createdByRole: "system",
      status: "failed",
      payload: { campaignId: campaign.id, syncRequests: 0, [FORMAT_MIGRATION_KEY]: true },
    });
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    const mine = (await migrationJobs()).filter((x) => x.status !== "failed");
    expect(mine.map((x) => [x.clientId, x.payload.campaignId])).toEqual([[b.ids.A, campaign.id]]);
    await runAll();
    expect((await job(mine[0]!.id)).status).toBe("succeeded");
    expect((await campaignRow(campaign.id))!.xiboContentKey!.startsWith("playlist:")).toBe(true);
  });

  it("passage échoué : la modification suivante par le commerçant passe quand même la campagne au plein écran ; toujours aucune nouvelle tâche automatique", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const legacy = await makeLegacy(campaign.id, b.ids.A, mA.xiboMediaId!);
    b.mock.control({ type: "http", method: "POST", path: "/api/playlist", status: 422, body: '{"error":{"message":"refus"}}', contentType: "application/json" });
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    await runAll();
    expect((await migrationJobs())[0]!.status).toBe("failed");
    // L'ancien contenu est toujours diffusé (pas de coupure après l'échec).
    expect(b.mock.state.layouts.has(legacy.legacyLayout.layoutId)).toBe(true);
    for (const id of legacy.eventIds) expect(b.mock.state.events.get(id)?.campaignId).toBe(legacy.legacyCampaign.campaignId);
    for (let i = 0; i < 3; i++) expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);

    b.mock.clearFaults();
    const { job: upd } = await updateCampaign(b.ctx.a, campaign.id, { ...form([mA.id], [s1.id]), name: "Happy hour 2" }, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboContentKey!.startsWith("playlist:")).toBe(true);
    expect(b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!.sourceType).toBe("playlist");
    expect(b.mock.state.layouts.has(legacy.legacyLayout.layoutId)).toBe(false);
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(0);
  });

  it("boucle du worker (étapes par défaut) : la campagne à l'ancienne forme est passée au plein écran sans intervention ; en panne, UNE seule tâche sur plusieurs tours", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
    const mA = await makeMedia("Café", b.ids.A);
    const { campaign } = await createCampaign(b.ctx.a, form([mA.id], [s1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    await makeLegacy(campaign.id, b.ids.A, mA.xiboMediaId!);
    b.mock.control({ type: "http", method: "POST", path: "/api/playlist", status: 422, body: '{"error":{"message":"refus"}}', contentType: "application/json" });

    const loop = createWorkerLoop({ ...b.deps, config: { ...b.deps.config, syncIntervalMs: 5, jobPollMs: 5 } }, JOB_HANDLERS);
    const running = loop.run();
    const deadline = Date.now() + 8000;
    let ticks = 0;
    while (Date.now() < deadline) {
      const mj = await migrationJobs();
      if (mj.length > 0 && mj.every((x) => x.status === "failed")) {
        ticks++;
        if (ticks > 10) break; // plusieurs tours après l'échec
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    loop.stop();
    await running;
    const mj = await migrationJobs();
    expect(mj).toHaveLength(1);
    expect(mj[0]!.status).toBe("failed");
    expect(mj[0]!.clientId).toBe(b.ids.A);
  });
});

// =====================================================================================
describe("QA T22 tour 2 — noms uniques : refus de Xibo", () => {
  let s1: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
  });

  it("nom stable ET nom de repli refusés à chaque fois : la tâche échoue après ses essais, UN seul layout créé (repris d'un essai à l'autre), aucun événement planifié sur un layout pas prêt", async () => {
    const m = await makeMedia("Promo", b.ids.A);
    b.mock.control({ type: "http", method: "PUT", path: "/api/layout/*", status: 422, body: '{"error":{"message":"nom refusé"}}', contentType: "application/json" });
    const from = b.mock.requests().length;
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll(30);
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.attempts).toBeLessThanOrEqual(b.deps.config.jobMaxAttempts);
    expect(requests(from, "POST", /^\/api\/layout\/fullscreen$/)).toHaveLength(1);
    expect(requests(from, "POST", /^\/api\/playlist$/)).toHaveLength(1);
    expect([...b.mock.state.events.values()].filter((e) => e.isPriority > 0)).toEqual([]);
    // Message du commerçant sans jargon.
    expect(done.error ?? "").not.toMatch(/layout|playlist|Xibo/i);
    expect((await broadcastRow(broadcast.id)).status).toBe("failed");
  });

  it("campagne à 2 designs dont le 2e nom est occupé par un autre layout : repli pour le 2e seulement, ordre gardé ; passage suivant sans écriture", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const base = (id: string) => `${campaignObjectPrefix(id)}${contentSignature([m1.xiboMediaId!, m2.xiboMediaId!])}`;
    // Un layout quelconque (pas à nous, autre dossier) occupe déjà le nom du 2e design.
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      {
        name: "Duo",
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
    expect((await job(j.id)).status).toBe("succeeded");
    const bl = await layoutOfB(`${base(campaign.id)}-2`, folderOf(b.ids.B).id, s2.xiboDisplayGroupId!);
    const { job: upd } = await updateCampaign(
      b.ctx.a,
      campaign.id,
      {
        name: "Duo",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: [m1.id, m2.id],
        screenIds: [s1.id],
      } as CampaignFormInput,
      { data, now: CAMPAIGN_NOW },
    );
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    const row = (await campaignRow(campaign.id))!;
    const [l1, l2] = row.xiboLayoutIds.map((id) => b.mock.state.layouts.get(id)!);
    expect(l1!.layout).toBe(`${base(campaign.id)}-1`);
    expect(l2!.layout).toBe(`${base(campaign.id)}-2-${l2!.layoutId}`);
    expect(b.mock.state.widgets.get([...b.mock.state.widgets.values()].find((w) => w.playlistId === l2!.sourceId)!.widgetId)!.mediaIds).toEqual([
      m2.xiboMediaId,
    ]);
    expectBIntact(bl, s2.xiboDisplayGroupId!);

    const from = b.mock.requests().length;
    const j2 = await resyncCampaign(campaign.id);
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(requests(from, "POST", /^\/api\/(layout\/fullscreen|playlist|campaign)$/)).toEqual([]);
    expect(requests(from, "PUT", /^\/api\/layout\/\d+$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
    expectBIntact(bl, s2.xiboDisplayGroupId!);
  });
});

// =====================================================================================
describe("QA T22 tour 2 — rejeu de la forme RÉELLE du rapport (X-Total-Count: 0) sur les parcours", () => {
  let s1: Screen;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.hideFullscreenLayouts = true;
  });

  it("express : 2e passage et arrêt avec la ligne réelle complète forcée (X-Total-Count: 0) : aucune création, arrêt complet", async () => {
    const promo = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    const name = expressLayoutName(broadcast.id);
    const [l] = layoutsNamed(name);
    const [p] = playlistsNamed(name);
    rapport(`/api/playlist/usage/layouts/${p!.playlistId}`, [ligneDe(l!)]);
    rapport(`/api/library/usage/layouts/${promo.xiboMediaId}`, [ligneDe(l!)]);
    const from = b.mock.requests().length;
    const j = await resyncExpress(broadcast.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(requests(from, "POST", /^\/api\/(layout\/fullscreen|playlist)$/)).toEqual([]);
    expect(requests(from, "PUT", /^\/api\/layout\/\d+$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);
    expect(b.mock.state.events.get((await broadcastRow(broadcast.id)).xiboEventId!)!.campaignId).toBe(l!.campaignId);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: new Date() });
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(l!.layoutId)).toBe(false);
    expect(b.mock.state.playlists.has(p!.playlistId)).toBe(false);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === l!.campaignId)).toEqual([]);
  });

  it("campagne : 2e passage, changement de designs puis suppression avec les lignes réelles complètes forcées : aucun doublon, tout retiré", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const f = (ids: string[]) =>
      ({
        name: "Soirée",
        frequency: "daily",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
        mode: "replace",
        mediaIds: ids,
        screenIds: [s1.id],
      }) as CampaignFormInput;
    const { campaign } = await createCampaign(b.ctx.a, f([m1.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    const prefix = campaignObjectPrefix(campaign.id);
    const row = (await campaignRow(campaign.id))!;
    const l = b.mock.state.layouts.get(row.xiboLayoutIds[0]!)!;
    const [p] = playlistsStarting(prefix);
    rapport(`/api/playlist/usage/layouts/${p!.playlistId}`, [ligneDe(l)]);
    const from = b.mock.requests().length;
    const j = await resyncCampaign(campaign.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(requests(from, "POST", /^\/api\/(layout\/fullscreen|playlist|campaign)$/)).toEqual([]);
    expect(requests(from, "DELETE", /./)).toEqual([]);

    const { job: upd } = await updateCampaign(b.ctx.a, campaign.id, f([m2.id]), { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(upd.id)).status).toBe("succeeded");
    expect(b.mock.state.layouts.has(l.layoutId)).toBe(false);
    expect(b.mock.state.playlists.has(p!.playlistId)).toBe(false);
    const row2 = (await campaignRow(campaign.id))!;
    expect(row2.xiboLayoutIds).toHaveLength(1);
    expect(playlistsStarting(prefix)).toHaveLength(1);

    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: CAMPAIGN_NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(playlistsStarting(prefix)).toEqual([]);
    expect([...b.mock.state.layouts.values()].filter((x) => x.layout.startsWith(prefix))).toEqual([]);
    expect(await campaignRow(campaign.id)).toBeUndefined();
  });
});
