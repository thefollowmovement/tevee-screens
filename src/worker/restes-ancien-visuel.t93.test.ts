// T93 : restes d'un ancien visuel.
// 1. Mise à jour de visuel ratée (Xibo en panne à chaque essai, échec au 3e),
//    puis pause ou client désactivé : une fois les passages retirés, tout ce
//    qui n'est pas le contenu actuel (celui des médias de la campagne, que la
//    reprise remettra à l'écran) est effacé ; la photo de l'ancien visuel peut
//    être supprimée ; la reprise est propre. Panne pendant ce ménage : l'arrêt
//    réussit, les restes restent notés, le ménage se fait à l'étape suivante.
//    Rien d'un autre client n'est touché.
// 2. Mise en page d'avant T22, connue seulement par son numéro en base : elle
//    n'est oubliée qu'une fois effacée, même si un essai échoue avant le ménage.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { deleteMedia } from "@/server/media/delete";
import { assignScreen } from "@/server/screens/assignment";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Screen = typeof screens.$inferSelect;

let b: Bench;
let data: DataAccess;
let s1: Screen;
let s2: Screen;
let s3: Screen;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let mB: typeof media.$inferSelect;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café", b.ids.A);
  m2 = await makeMedia("Menu midi", b.ids.A);
  mB = await makeMedia("Baguette", b.ids.B);
  b.deps.sleep = async () => undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(afterEachRun: () => unknown = () => undefined, max = 40) {
  for (let i = 0; i < max; i++) {
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
    await afterEachRun();
  }
  throw new Error("file de tâches jamais vide");
}
async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}
async function makeMedia(name: string, clientId: string) {
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await b.handle.db.insert(media).values(values).returning())[0]!;
}

const formA = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id, s3.id], ...patch,
});
const formB = (): CampaignFormInput => formA({ name: "Pain chaud", mediaIds: [mB.id], screenIds: [s2.id] });
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const lastSync = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).sort((x, y) => +y.createdAt - +x.createdAt)[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const leftLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("ancien contenu pas encore retiré"));
const target = (eventId: number) => b.mock.state.events.get(eventId)?.campaignId;

async function createdA() {
  const { campaign } = await createCampaign(b.ctx.a, formA(), { data, now: NOW });
  await runAll();
  const row = await rowOf(campaign.id);
  expect(row.xiboLayoutIds).toHaveLength(1);
  return { id: campaign.id, old: row.xiboCampaignId!, oldLayout: row.xiboLayoutIds[0]! };
}

/** Tout ce que Xibo a pour cette campagne. */
function contentsOf(id: string) {
  const s = b.mock.state;
  const xibo = [...s.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId);
  return {
    campaigns: xibo,
    layouts: [...s.layouts.values()].filter((l) => l.layout.includes(id)).length,
    playlists: [...s.playlists.values()].filter((p) => p.name.includes(id)).length,
    events: [...s.events.values()].filter((e) => xibo.includes(e.campaignId!)).map((e) => e.eventId).sort((x, y) => x - y),
  };
}
/** Objets Xibo de la campagne `id` (à calculer AVANT l'action observée), et groupes d'écrans exclus de la comparaison. */
function ownedBy(id: string, displayGroups: Set<number>) {
  const s = b.mock.state;
  const layouts = new Set([...s.layouts.values()].filter((l) => l.layout.includes(id)).map((l) => l.layoutId));
  const campaignIds = new Set(
    [...s.campaigns.values()].filter((c) => c.name?.includes(id) || c.layoutIds.some((l) => layouts.has(l))).map((c) => c.campaignId),
  );
  return { id, campaignIds, layouts, displayGroups };
}
/** Copie de tout l'état Xibo qui n'appartient PAS à `owned`. */
function outside(owned: ReturnType<typeof ownedBy>) {
  const s = b.mock.state;
  return structuredClone({
    campaigns: [...s.campaigns.values()].filter((c) => !owned.campaignIds.has(c.campaignId)),
    layouts: [...s.layouts.values()].filter((l) => !owned.layouts.has(l.layoutId)),
    playlists: [...s.playlists.values()].filter((p) => !p.name.includes(owned.id)),
    events: [...s.events.values()].filter(
      (e) => !owned.campaignIds.has(e.campaignId!) && !(e.displayGroupIds ?? []).some((g) => owned.displayGroups.has(g)),
    ),
    media: [...s.media.values()].map((m) => ({ mediaId: m.mediaId, name: m.name, retired: m.retired })),
  });
}
/** Chaque passage vise une campagne Xibo existante, avec ses mises en page et leur playlist. */
function expectShown(eventIds: number[]) {
  const s = b.mock.state;
  for (const eventId of eventIds) {
    const shown = s.campaigns.get(s.events.get(eventId)?.campaignId ?? -1);
    expect(shown?.layoutIds.length, `événement ${eventId}`).toBeGreaterThan(0);
    for (const l of shown!.layoutIds) expect(s.layouts.has(l), `mise en page ${l}`).toBe(true);
    expect([...s.playlists.values()].filter((p) => p.name.startsWith(shown!.name!)).length, `playlist de ${shown!.name}`).toBeGreaterThan(0);
  }
}
/** Remise à l'écran propre : un seul passage par écran, sur le contenu actuel (le nouveau visuel), rien d'autre. */
async function expectCleanRestart(id: string, on: Screen[]) {
  const row = await rowOf(id);
  const events = await recorded(id);
  expect(events).toHaveLength(on.length);
  for (const e of events) expect(target(e)).toBe(row.xiboCampaignId);
  expectShown(events);
  const groups = events.map((e) => b.mock.state.events.get(e)!.displayGroupIds);
  expect(groups.map((g) => g.length)).toEqual(on.map(() => 1));
  expect(groups.flat().sort()).toEqual(on.map((s) => s.xiboDisplayGroupId!).sort());
  expect(contentsOf(id)).toEqual({ campaigns: [row.xiboCampaignId], layouts: 1, playlists: 1, events });
  expect(row).toMatchObject({ xiboContentKey: `playlist:${m2.xiboMediaId}`, xiboPreviousCampaigns: [] });
  expect(row.xiboLayoutIds).toHaveLength(1);
  // Le nouveau visuel : la playlist diffusée contient le média de m2.
  const playlist = [...b.mock.state.playlists.values()].find((p) => p.name.includes(id))!;
  const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlist.playlistId);
  expect(widgets.flatMap((w) => w.mediaIds)).toEqual([m2.xiboMediaId]);
}

const STOPS: [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>][] = [
  ["pause", (id) => pauseCampaign(b.ctx.a, id, { data }), (id) => resumeCampaign(b.ctx.a, id, { data, now: NOW })],
  [
    "client désactivé",
    () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }),
    () => setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW }),
  ],
];

/**
 * Endroit où Xibo tombe en panne pendant la mise à jour du visuel (à chaque
 * essai : échec au 3e), et ce qui reste du nouveau contenu après.
 */
const FAILURES = [
  { where: "écriture des passages (nouveau contenu enregistré)", path: "/api/schedule/*", method: "PUT", built: { campaign: true, layouts: 1, playlists: 1 } },
  { where: "création de la campagne Xibo (nouveau contenu en partie construit)", path: "/api/campaign", method: "POST", built: { campaign: false, layouts: 1, playlists: 1 } },
] as const;
/** Panne avant toute construction du nouveau contenu : rien de lui dans Xibo. */
const NOTHING_BUILT = { where: "création de la playlist (rien du nouveau contenu)", path: "/api/playlist", method: "POST" } as const;
type Failure = Pick<(typeof FAILURES)[number], "path" | "method">;

/** Mise à jour du visuel (m1 → m2) ratée : Xibo en panne à chaque essai. */
async function failedUpdate(id: string, f: Failure) {
  b.mock.control({ type: "http", path: f.path, method: f.method, status: 503 });
  const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
  await runAll();
  expect(await jobRow(job.id)).toMatchObject({ status: "failed", attempts: 3 });
  b.mock.clearFaults();
}

describe("T93 — mise à jour ratée, puis arrêt : l'ancien contenu part, l'actuel reste", () => {
  it.each(STOPS.flatMap(([t, stop, restart]) => FAILURES.map((f) => [t, f.where, f, stop, restart] as const)))(
    "%s après une panne (%s) : plus rien de l'ancien, photo supprimable ; reprise au bon visuel, un passage par écran",
    async (title, _w, f, stop, restart) => {
      const { id, old, oldLayout } = await createdA();
      await failedUpdate(id, f);
      await stop(id);
      await runAll();
      expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
      expect(leftLogs()).toEqual([]);

      // Plus rien de l'ancien contenu ; le contenu actuel (ce qui a été construit du nouveau) est là.
      const row = await rowOf(id);
      const kept = contentsOf(id);
      expect(b.mock.state.campaigns.has(old)).toBe(false);
      expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
      expect(kept).toEqual({
        campaigns: f.built.campaign ? [row.xiboCampaignId] : [],
        layouts: f.built.layouts,
        playlists: f.built.playlists,
        events: [],
      });
      expect(row).toMatchObject({ xiboContentKey: `playlist:${m2.xiboMediaId}`, xiboPreviousCampaigns: [] });
      expect(row.xiboCampaignId === null).toBe(!f.built.campaign);
      expect(row.xiboLayoutIds).toHaveLength(f.built.layouts);
      for (const l of row.xiboLayoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);

      // La photo de l'ancien visuel peut être supprimée (par le commerçant ; client désactivé : l'équipe Tevee).
      const who = title === "pause" ? b.ctx.a : b.ctx.admin;
      const removal = await deleteMedia(who, m1.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
      await runAll();
      expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
      expect(b.mock.state.media.has(m1.xiboMediaId!)).toBe(false);

      await restart(id);
      await runAll();
      expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
      await expectCleanRestart(id, [s1, s3]);
    },
  );

  it.each(STOPS)("%s : le contenu actuel déjà construit n'est ni effacé ni reconstruit à la reprise", async (_t, stop, restart) => {
    const { id } = await createdA();
    await failedUpdate(id, FAILURES[0]);
    const current = await rowOf(id);
    // Mise à jour ratée après l'enregistrement : l'ancienne mise en page reste notée après la nouvelle (T93, critère 2).
    expect(current.xiboLayoutIds).toHaveLength(2);
    const deleted: number[] = [];
    for (const what of ["deleteCampaign", "deleteLayout", "deletePlaylist"] as const) {
      const original = b.xibo[what].bind(b.xibo);
      vi.spyOn(b.xibo, what).mockImplementation(async (n: number) => {
        deleted.push(n);
        await original(n);
      });
    }
    await stop(id);
    await runAll();
    await restart(id);
    await runAll();
    expect(deleted).not.toContain(current.xiboCampaignId);
    expect(deleted).not.toContain(current.xiboLayoutIds[0]);
    expect(await rowOf(id)).toMatchObject({ xiboCampaignId: current.xiboCampaignId, xiboLayoutIds: [current.xiboLayoutIds[0]] });
    await expectCleanRestart(id, [s1, s3]);
  });

  // Rien du nouveau contenu dans Xibo : comme avant T93 (et comme le veut T09b pour une modification
  // pendant la pause), rien n'est effacé à l'arrêt ; l'ancien contenu part à la reprise.
  it.each<[string, (id: string) => Promise<void>, (typeof STOPS)[number]]>([
    ["mise à jour ratée avant toute construction, puis pause", (id) => failedUpdate(id, NOTHING_BUILT), STOPS[0]],
    ["mise à jour ratée avant toute construction, puis client désactivé", (id) => failedUpdate(id, NOTHING_BUILT), STOPS[1]],
    [
      "pause, puis visuel changé pendant la pause",
      async (id) => {
        await pauseCampaign(b.ctx.a, id, { data });
        await runAll();
        const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
        await runAll();
        expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
      },
      STOPS[0],
    ],
  ])("%s : rien du nouveau contenu dans Xibo, rien n'est effacé ; la reprise construit le nouveau et retire l'ancien", async (_t, before, [, stop, restart]) => {
    const { id, old, oldLayout } = await createdA();
    await before(id);
    const row = await rowOf(id);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(contentsOf(id)).toEqual({ campaigns: [old], layouts: 1, playlists: 1, events: [] });
    expect(b.mock.state.layouts.has(oldLayout)).toBe(true);
    expect(await rowOf(id)).toMatchObject({ xiboCampaignId: row.xiboCampaignId, xiboLayoutIds: row.xiboLayoutIds, xiboContentKey: row.xiboContentKey });
    await restart(id);
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    await expectCleanRestart(id, [s1, s3]);
    const removal = await deleteMedia(b.ctx.a, m1.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
    await runAll();
    expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
  });
});

describe("T93 — Xibo en panne pendant ce ménage", () => {
  const PANNES = [
    ["la campagne Xibo", "/api/campaign/*"],
    ["la mise en page", "/api/layout/*"],
    ["la playlist", "/api/playlist/*"],
  ] as const;
  it.each(
    STOPS.flatMap(([t, stop, restart]) =>
      FAILURES.flatMap((f) => PANNES.map(([what, path]) => [t, f.where, what, f, path, stop, restart] as const)),
    ),
  )("%s après une panne (%s), effacement de %s refusé : arrêt réussi, restes notés, ménage fait à la reprise", async (_t, _w, _p, f, path, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, f);
    b.mock.control({ type: "http", path, method: "DELETE", status: 500 });
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(contentsOf(id).events).toEqual([]);
    expect(leftLogs()).toHaveLength(1);
    // Restes toujours notés en base : l'ancienne campagne Xibo (actuelle ou précédente) et l'ancienne mise en page.
    const row = await rowOf(id);
    const noted = [row.xiboCampaignId, ...((row.xiboPreviousCampaigns ?? []) as { xiboCampaignId: number }[]).map((p) => p.xiboCampaignId)];
    expect(noted).toContain(old);
    expect(row.xiboLayoutIds).toContain(oldLayout);
    b.mock.clearFaults();
    await restart(id);
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    await expectCleanRestart(id, [s1, s3]);
  });

  it.each(STOPS)("%s, panne puis nouvel arrêt sans reprise : le second arrêt finit le ménage", async (_t, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, FAILURES[1]);
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500 });
    await stop(id);
    await runAll();
    expect(leftLogs()).toHaveLength(1);
    b.mock.clearFaults();
    // Client réactivé puis désactivé de nouveau, ou campagne reprise puis remise en pause.
    await restart(id);
    await stop(id);
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    expect(contentsOf(id).events).toEqual([]);
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
  });
});

describe("T93 — isolation entre clients", () => {
  it.each(STOPS)("%s chez A après une mise à jour ratée : rien ne bouge chez B, qui passe toujours ; B ne peut rien sur la campagne de A", async (_t, stop) => {
    const { campaign: other } = await createCampaign(b.ctx.b, formB(), { data, now: NOW });
    await runAll();
    const { id } = await createdA();
    await failedUpdate(id, FAILURES[1]);
    const owned = ownedBy(id, new Set([s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!]));
    const before = outside(owned);
    const eventsB = await recorded(other.id);
    expect(eventsB).toHaveLength(1);
    await stop(id);
    await runAll();
    expect(outside(owned)).toEqual(before);
    expectShown(eventsB);
    expect(target(eventsB[0]!)).toBe((await rowOf(other.id)).xiboCampaignId);
    await expect(pauseCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    await expect(resumeCampaign(b.ctx.b, id, { data, now: NOW })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    await expect(data.campaigns.get(b.ctx.b, id)).rejects.toThrow();
  });

  it("B en pause, puis désactivé, pendant que A garde les restes d'une mise à jour ratée : rien de A n'est touché", async () => {
    const { campaign: other } = await createCampaign(b.ctx.b, formB(), { data, now: NOW });
    await runAll();
    const { id, old } = await createdA();
    await failedUpdate(id, FAILURES[0]);
    const eventsA = await recorded(id);
    const owned = ownedBy(other.id, new Set([s2.xiboDisplayGroupId!]));
    const before = outside(owned);
    await pauseCampaign(b.ctx.b, other.id, { data });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    expect(outside(owned)).toEqual(before);
    // L'écran de A montre toujours l'ancien visuel, complet (la mise à jour a échoué).
    for (const e of eventsA) expect(target(e)).toBe(old);
    expectShown(eventsA);
  });
});

describe("T93 — mise en page d'avant T22 connue seulement par son numéro", () => {
  it("essai qui échoue avant le ménage : elle reste notée en base ; l'essai suivant l'efface du Xibo simulé", async () => {
    b.mock.state.hideFullscreenLayouts = true;
    const { id } = await createdA();
    // Campagne remise à la forme d'avant T22 : mise en page `type=media`, invisible de GET /layout,
    // hors de toute playlist, connue seulement par son numéro en base.
    const current = await rowOf(id);
    const prefix = campaignObjectPrefix(id);
    const folderId = b.mock.state.campaigns.get(current.xiboCampaignId!)!.folderId!;
    const legacyLayout = await b.xibo.createFullscreenLayout({ id: m1.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(legacyLayout.layoutId, { name: `${prefix}0123456789-1`, folderId });
    await b.xibo.publishLayout(legacyLayout.layoutId);
    const legacy = await b.xibo.createCampaign({ name: `${prefix}0123456789`, folderId, layoutIds: [legacyLayout.layoutId] });
    for (const e of b.mock.state.events.values()) if (e.campaignId === current.xiboCampaignId) e.campaignId = legacy.campaignId;
    await b.xibo.deleteCampaign(current.xiboCampaignId!);
    for (const l of current.xiboLayoutIds) await b.xibo.deleteLayout(l);
    for (const p of [...b.mock.state.playlists.values()].filter((x) => x.name.startsWith(prefix))) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacy.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(m1.xiboMediaId) })
      .where(eq(campaigns.id, id));
    expect((await b.xibo.listLayouts({ layout: prefix })).map((l) => l.layoutId)).not.toContain(legacyLayout.layoutId);

    // Premier essai : panne après la construction du nouveau contenu, avant le ménage.
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 503, times: 1 });
    const notedAfterRun: number[][] = [];
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll(async () => void notedAfterRun.push((await rowOf(id)).xiboLayoutIds));
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", attempts: 1, error: null });
    // Après l'essai raté : toujours notée (après la nouvelle mise en page).
    expect(notedAfterRun[0]).toHaveLength(2);
    expect(notedAfterRun[0]![1]).toBe(legacyLayout.layoutId);
    // Essai suivant : effacée, puis oubliée.
    expect(b.mock.state.layouts.has(legacyLayout.layoutId)).toBe(false);
    expect(b.mock.state.campaigns.has(legacy.campaignId)).toBe(false);
    await expectCleanRestart(id, [s1, s3]);
  });
});
