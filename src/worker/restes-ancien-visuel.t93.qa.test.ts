// QA T93 : restes d'un ancien visuel, cas limites.
// - aucune lecture ni écriture Xibo de plus en temps normal (pause, client désactivé, arrêt répété) ;
// - panne à chaque étape de la construction du nouveau contenu, puis arrêt, puis reprise :
//   jamais d'écran vide, l'ancien visuel supprimable, reprise au bon visuel ;
// - trois contenus (deux mises à jour ratées de suite), visuel à plusieurs médias construit en partie ;
// - visuel changé pendant la pause, client désactivé puis réactivé puis pause, suppression ;
// - panne pendant le ménage des restes d'une construction partielle (lecture des playlists) ;
// - isolation : objets au nom de la campagne de A plantés dans le dossier de B.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { deleteMedia } from "@/server/media/delete";
import { assignScreen } from "@/server/screens/assignment";
import { findClientFolder } from "@/server/xibo/client-folder";
import { campaignObjectPrefix, contentSignature } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

let b: Bench;
let data: DataAccess;
let s1: Screen;
let s2: Screen;
let s3: Screen;
let m1: Media;
let m2: Media;
let m3: Media;
let mB: Media;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café", b.ids.A);
  m2 = await makeMedia("Menu midi", b.ids.A);
  m3 = await makeMedia("Dessert", b.ids.A);
  mB = await makeMedia("Baguette", b.ids.B);
  b.deps.sleep = async () => undefined;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(max = 60) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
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
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const lastSync = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).sort((x, y) => +y.createdAt - +x.createdAt)[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const leftLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("ancien contenu pas encore retiré"));
/** T95 : panne avant qu'un reste soit connu (lecture des playlists) : la ligne dit que les restes ne sont pas vérifiés. */
const uncheckedLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("restes d'un ancien contenu non vérifiés"));
const mediaDeps = () => ({ data, storageDir: b.deps.config.storageDir }) as Parameters<typeof deleteMedia>[2];

/** Tout ce que Xibo a pour cette campagne (par nom). */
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
/** Médias Xibo présents dans les playlists de la campagne `id` dont le nom commence par `name`. */
function mediaOfPlaylists(name: string) {
  const s = b.mock.state;
  const playlists = [...s.playlists.values()].filter((p) => p.name.startsWith(name)).sort((x, y) => x.name.localeCompare(y.name));
  return playlists.map((p) => [...s.widgets.values()].filter((w) => w.playlistId === p.playlistId).flatMap((w) => w.mediaIds));
}
/** Aucun écran vide : chaque passage vise une campagne Xibo existante dont les mises en page existent. */
function expectShown(eventIds: number[]) {
  const s = b.mock.state;
  expect(eventIds.length).toBeGreaterThan(0);
  for (const eventId of eventIds) {
    const shown = s.campaigns.get(s.events.get(eventId)?.campaignId ?? -1);
    expect(shown?.layoutIds.length, `événement ${eventId}`).toBeGreaterThan(0);
    for (const l of shown!.layoutIds) expect(s.layouts.has(l), `mise en page ${l}`).toBe(true);
  }
}
/** Reprise propre au visuel `visual` : un passage par écran, une seule campagne Xibo, rien d'autre de la campagne. */
async function expectCleanRestart(id: string, visual: Media[], on: Screen[] = [s1, s3]) {
  const row = await rowOf(id);
  const events = await recorded(id);
  expect(events).toHaveLength(on.length);
  for (const e of events) expect(b.mock.state.events.get(e)?.campaignId).toBe(row.xiboCampaignId);
  expectShown(events);
  const groups = events.flatMap((e) => b.mock.state.events.get(e)!.displayGroupIds).sort();
  expect(groups).toEqual(on.map((s) => s.xiboDisplayGroupId!).sort());
  expect(contentsOf(id)).toEqual({ campaigns: [row.xiboCampaignId], layouts: visual.length, playlists: visual.length, events });
  expect(row).toMatchObject({ xiboContentKey: `playlist:${visual.map((m) => m.xiboMediaId).join(",")}`, xiboPreviousCampaigns: [] });
  expect(row.xiboLayoutIds).toHaveLength(visual.length);
  const name = `${campaignObjectPrefix(id)}${contentSignature(visual.map((m) => m.xiboMediaId!))}`;
  expect(mediaOfPlaylists(name)).toEqual(visual.map((m) => [m.xiboMediaId]));
  // Les mises en page diffusées sont exactement celles notées en base.
  expect([...b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds].sort()).toEqual([...row.xiboLayoutIds].sort());
}

const pause = (id: string) => pauseCampaign(b.ctx.a, id, { data });
const resume = (id: string) => resumeCampaign(b.ctx.a, id, { data, now: NOW });
const deactivate = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
const reactivate = () => setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
const STOPS: [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>][] = [
  ["pause", pause, resume],
  ["client désactivé", deactivate, reactivate],
];

async function created(form: CampaignFormInput = formA()) {
  const { campaign } = await createCampaign(b.ctx.a, form, { data, now: NOW });
  await runAll();
  const row = await rowOf(campaign.id);
  expect(row.xiboCampaignId).not.toBeNull();
  return { id: campaign.id, old: row.xiboCampaignId!, oldLayouts: row.xiboLayoutIds };
}

type Fault = { path: string; method: "PUT" | "POST" | "GET" | "DELETE"; skip?: number };
/** Mise à jour (vers `mediaIds`) ratée : Xibo en panne à cet endroit à chaque essai. */
async function failedUpdate(id: string, f: Fault, patch: Form) {
  b.mock.control({ type: "http", path: f.path, method: f.method, status: 503, ...(f.skip ? { skip: f.skip } : {}) });
  const { job } = await updateCampaign(b.ctx.a, id, formA(patch), { data, now: NOW });
  await runAll();
  expect((await jobRow(job.id)).status).toBe("failed");
  b.mock.clearFaults();
}

/**
 * Appels Xibo de contenu qui visent CETTE campagne pendant `action` : recherche de ses playlists
 * (par son préfixe), rapport d'utilisation, lecture des mises en page, et tout effacement de
 * contenu. (La désactivation d'un client lit aussi d'autres playlists, celles des écrans : hors sujet.)
 */
async function contentCallsDuring(id: string, action: () => Promise<unknown>) {
  const prefix = campaignObjectPrefix(id);
  const calls: string[] = [];
  const spy = <K extends "listPlaylists" | "listLayoutsUsingPlaylist" | "listLayouts" | "deleteCampaign" | "deleteLayout" | "deletePlaylist">(
    what: K,
    keep: (arg: unknown) => boolean,
  ) => {
    const original = (b.xibo[what] as (...a: unknown[]) => Promise<unknown>).bind(b.xibo);
    (b.xibo as unknown as Record<string, unknown>)[what] = async (...args: unknown[]) => {
      if (keep(args[0])) calls.push(`${what} ${JSON.stringify(args[0])}`);
      return original(...args);
    };
    return () => void ((b.xibo as unknown as Record<string, unknown>)[what] = original);
  };
  const named = (arg: unknown) => JSON.stringify(arg ?? null).includes(prefix);
  const restore = [
    spy("listPlaylists", named),
    spy("listLayouts", named),
    spy("listLayoutsUsingPlaylist", () => true),
    spy("deleteCampaign", () => true),
    spy("deleteLayout", () => true),
    spy("deletePlaylist", () => true),
  ];
  try {
    await action();
  } finally {
    for (const r of restore) r();
  }
  return calls;
}

describe("QA T93 — temps normal : aucun appel Xibo de plus", () => {
  it.each(STOPS)("%s d'une campagne à jour, puis second arrêt et reprise : aucune lecture de playlist ni de mise en page, aucun effacement", async (_t, stop, restart) => {
    const { id } = await created();
    const first = await contentCallsDuring(id, async () => {
      await stop(id);
      await runAll();
    });
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(first).toEqual([]);
    // Campagne en pause puis client désactivé (second arrêt sur une campagne déjà arrêtée).
    const second = await contentCallsDuring(id, async () => {
      if (_t === "pause") await deactivate();
      else await pause(id);
      await runAll();
    });
    expect(second).toEqual([]);
    expect(leftLogs()).toEqual([]);
    if (_t === "pause") await reactivate();
    else await restart(id);
    await runAll();
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m1]);
  });

  it("mise à jour réussie, puis pause : aucun reste, aucun appel de contenu de plus", async () => {
    const { id } = await created();
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect((await rowOf(id)).xiboLayoutIds).toHaveLength(1);
    const calls = await contentCallsDuring(id, async () => {
      await pause(id);
      await runAll();
    });
    expect(calls).toEqual([]);
  });

  it("campagne en pause, horaire changé pendant la pause, puis client désactivé : aucun appel de contenu", async () => {
    const { id } = await created();
    await pause(id);
    await runAll();
    const calls = await contentCallsDuring(id, async () => {
      const { job } = await updateCampaign(b.ctx.a, id, formA({ startTime: "16:00" }), { data, now: NOW });
      await runAll();
      expect((await jobRow(job.id)).status).toBe("succeeded");
      await deactivate();
      await runAll();
    });
    expect(calls).toEqual([]);
  });
});

/** Endroits où la construction du nouveau contenu peut tomber en panne (dans l'ordre). */
const STEPS: [string, Fault, boolean][] = [
  // [nom, panne, une partie du nouveau contenu existe-t-elle dans Xibo ?]
  ["création de la playlist", { path: "/api/playlist", method: "POST" }, false],
  ["ajout du média à la playlist", { path: "/api/playlist/library/assign/*", method: "POST" }, true],
  ["création de la mise en page", { path: "/api/layout/fullscreen", method: "POST" }, true],
  ["renommage de la mise en page", { path: "/api/layout/*", method: "PUT" }, true],
  ["publication de la mise en page", { path: "/api/layout/publish/*", method: "PUT" }, true],
  ["création de la campagne Xibo", { path: "/api/campaign", method: "POST" }, true],
  ["écriture des passages", { path: "/api/schedule/*", method: "PUT" }, true],
];

describe("QA T93 — panne à chaque étape, puis arrêt, puis reprise", () => {
  it.each(STOPS.flatMap(([t, stop, restart]) => STEPS.map(([w, f, built]) => [t, w, f, built, stop, restart] as const)))(
    "%s après une panne à l'étape « %s » : arrêt réussi, plus rien à l'écran, reprise au nouveau visuel sans écran vide, ancienne photo supprimable",
    async (title, _w, f, built, stop, restart) => {
      const { id, old, oldLayouts } = await created();
      await failedUpdate(id, f, { mediaIds: [m2.id] });
      // L'écran montre toujours l'ancien visuel, complet, après l'échec.
      expectShown(await recorded(id));
      await stop(id);
      await runAll();
      expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
      expect(leftLogs()).toEqual([]);
      expect(contentsOf(id).events).toEqual([]);
      const row = await rowOf(id);
      // Ce qui reste noté en base existe toujours dans Xibo (rien d'oublié ni de faux).
      if (row.xiboCampaignId !== null) expect(b.mock.state.campaigns.has(row.xiboCampaignId)).toBe(true);
      for (const l of row.xiboLayoutIds) expect(b.mock.state.layouts.has(l), `mise en page notée ${l}`).toBe(true);
      if (built) {
        // Une partie du nouveau contenu existe : l'ancien est parti.
        expect(b.mock.state.campaigns.has(old)).toBe(false);
        for (const l of oldLayouts) expect(b.mock.state.layouts.has(l)).toBe(false);
        expect(row.xiboPreviousCampaigns).toEqual([]);
        const who = title === "pause" ? b.ctx.a : b.ctx.admin;
        const removal = await deleteMedia(who, m1.id, mediaDeps());
        await runAll();
        expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
      }
      await restart(id);
      await runAll();
      expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
      await expectCleanRestart(id, [m2]);
      expect(b.mock.state.campaigns.has(old)).toBe(false);
    },
  );
});

describe("QA T93 — plusieurs contenus", () => {
  it.each(STOPS)("%s après deux mises à jour ratées de suite (trois contenus) : seul le dernier reste ; les deux anciennes photos supprimables", async (title, stop, restart) => {
    const { id, old } = await created();
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    const second = (await rowOf(id)).xiboCampaignId!;
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m3.id] });
    const third = await rowOf(id);
    expect(third.xiboLayoutIds).toHaveLength(3);
    expect(third.xiboPreviousCampaigns).toHaveLength(2);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.campaigns.has(second)).toBe(false);
    expect(contentsOf(id)).toEqual({ campaigns: [third.xiboCampaignId], layouts: 1, playlists: 1, events: [] });
    expect(await rowOf(id)).toMatchObject({ xiboCampaignId: third.xiboCampaignId, xiboLayoutIds: [third.xiboLayoutIds[0]], xiboPreviousCampaigns: [] });
    const who = title === "pause" ? b.ctx.a : b.ctx.admin;
    for (const m of [m1, m2]) {
      const removal = await deleteMedia(who, m.id, mediaDeps());
      await runAll();
      expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
    }
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m3]);
  });

  it.each(STOPS)("%s après une mise à jour ratée (enregistrée) puis une autre ratée avant toute construction : arrêt sans écran cassé, reprise propre au dernier visuel", async (_t, stop, restart) => {
    const { id, old } = await created();
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    await failedUpdate(id, { path: "/api/playlist", method: "POST" }, { mediaIds: [m3.id] });
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(contentsOf(id).events).toEqual([]);
    const row = await rowOf(id);
    if (row.xiboCampaignId !== null) expect(b.mock.state.campaigns.has(row.xiboCampaignId)).toBe(true);
    for (const l of row.xiboLayoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m3]);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    for (const m of [m1, m2]) {
      const removal = await deleteMedia(b.ctx.a, m.id, mediaDeps());
      await runAll();
      expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
    }
  });

  it.each(STOPS)("%s après une panne sur la 2e playlist d'un visuel à deux médias : la 1re est gardée, l'ancien part ; reprise avec les deux", async (_t, stop, restart) => {
    const { id, old, oldLayouts } = await created();
    await failedUpdate(id, { path: "/api/playlist", method: "POST", skip: 1 }, { mediaIds: [m2.id, m3.id] });
    expect(contentsOf(id).playlists).toBe(2); // ancienne + 1re du nouveau visuel
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    for (const l of oldLayouts) expect(b.mock.state.layouts.has(l)).toBe(false);
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 1, playlists: 1, events: [] });
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m2, m3]);
  });

  it("visuel à deux médias ramené à un seul (panne aux passages), puis pause : une seule mise en page gardée, la bonne", async () => {
    const { id } = await created(formA({ mediaIds: [m1.id, m2.id] }));
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    const row = await rowOf(id);
    expect(row.xiboLayoutIds).toHaveLength(3);
    await pause(id);
    await runAll();
    expect(await rowOf(id)).toMatchObject({ xiboLayoutIds: [row.xiboLayoutIds[0]] });
    expect(b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds).toEqual([row.xiboLayoutIds[0]]);
    expect(contentsOf(id)).toEqual({ campaigns: [row.xiboCampaignId], layouts: 1, playlists: 1, events: [] });
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });

  it("retour à l'ancien visuel après une mise à jour ratée (les deux ratées aux passages), puis pause : l'ancien visuel est gardé, l'autre part", async () => {
    const { id, old, oldLayouts } = await created();
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    const middle = (await rowOf(id)).xiboCampaignId!;
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m1.id] });
    expect((await rowOf(id)).xiboCampaignId).toBe(old);
    await pause(id);
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect(b.mock.state.campaigns.has(middle)).toBe(false);
    expect(await rowOf(id)).toMatchObject({ xiboCampaignId: old, xiboLayoutIds: oldLayouts, xiboPreviousCampaigns: [] });
    const removal = await deleteMedia(b.ctx.a, m2.id, mediaDeps());
    await runAll();
    expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m1]);
    expect((await rowOf(id)).xiboCampaignId).toBe(old);
  });
});

describe("QA T93 — enchaînements après une mise à jour ratée", () => {
  it("pause, puis visuel changé pendant la pause (vers un 3e), puis reprise : reprise au 3e visuel, plus rien des deux autres", async () => {
    const { id, old } = await created();
    await failedUpdate(id, { path: "/api/campaign", method: "POST" }, { mediaIds: [m2.id] });
    await pause(id);
    await runAll();
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m3.id] }), { data, now: NOW });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m3]);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
  });

  it("pause, puis retour à l'ancien visuel (déjà effacé) pendant la pause, puis reprise : l'ancien visuel est reconstruit, aucun écran vide", async () => {
    const { id, old } = await created();
    await failedUpdate(id, { path: "/api/campaign", method: "POST" }, { mediaIds: [m2.id] });
    await pause(id);
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m1.id] }), { data, now: NOW });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    // Client désactivé pendant la pause : second arrêt, avec un visuel en base qui n'est plus celui gardé.
    await deactivate();
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    await reactivate();
    await runAll();
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m1]);
  });

  it("client désactivé, réactivé, puis pause : chaque étape réussit, reprise propre", async () => {
    const { id, old } = await created();
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    await deactivate();
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    await reactivate();
    await runAll();
    await expectCleanRestart(id, [m2]);
    await pause(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(contentsOf(id).events).toEqual([]);
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });

  it("panne en construction, pause, puis suppression : plus rien de la campagne dans Xibo, les deux photos supprimables", async () => {
    const { id } = await created();
    await failedUpdate(id, { path: "/api/layout/publish/*", method: "PUT" }, { mediaIds: [m2.id] });
    await pause(id);
    await runAll();
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded" });
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 0, playlists: 0, events: [] });
    for (const m of [m1, m2]) {
      const removal = await deleteMedia(b.ctx.a, m.id, mediaDeps());
      await runAll();
      expect(await jobRow(removal.id)).toMatchObject({ status: "succeeded", error: null });
    }
  });

  it("nouveau visuel pas prêt (média pas encore envoyé) après une mise à jour ratée, puis pause : rien du contenu enregistré n'est perdu", async () => {
    const { id } = await created();
    await failedUpdate(id, { path: "/api/schedule/*", method: "PUT" }, { mediaIds: [m2.id] });
    const saved = await rowOf(id);
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m3.id));
    await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m3.id] }), { data, now: NOW }).catch(() => undefined);
    await runAll();
    await pause(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded" });
    // Contenu enregistré (m2) gardé, ancien (m1) parti.
    const row = await rowOf(id);
    expect(row.xiboCampaignId).toBe(saved.xiboCampaignId);
    expect(b.mock.state.campaigns.has(saved.xiboCampaignId!)).toBe(true);
    for (const l of row.xiboLayoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
  });
});

describe("QA T93 — visuel changé pendant la pause, Xibo en panne", () => {
  it("la modification réussit comme avant (lecture des playlists ratée : une ligne au journal, rien d'effacé)", async () => {
    const { id, old } = await created();
    await pause(id);
    await runAll();
    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500 });
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    b.mock.clearFaults();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect((await rowOf(id)).xiboCampaignId).toBe(old);
    await resume(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });
});

describe("QA T93 — panne pendant le ménage d'une construction partielle", () => {
  it.each(
    STOPS.flatMap(([t, stop, restart]) =>
      (
        [
          ["lecture des playlists", { path: "/api/playlist", method: "GET" }],
          ["rapport d'utilisation", { path: "/api/playlist/usage/layouts/*", method: "GET" }],
          ["effacement de la campagne Xibo", { path: "/api/campaign/*", method: "DELETE" }],
          ["effacement de la mise en page", { path: "/api/layout/*", method: "DELETE" }],
          ["effacement de la playlist", { path: "/api/playlist/*", method: "DELETE" }],
        ] as const
      ).map(([w, f]) => [t, w, f, stop, restart] as const),
    ),
  )("%s, panne (%s) : arrêt réussi, une ligne au journal, rien d'oublié en base ; le second arrêt finit le ménage", async (_t, _w, f, stop, restart) => {
    const { id, old, oldLayouts } = await created();
    await failedUpdate(id, { path: "/api/campaign", method: "POST" }, { mediaIds: [m2.id] });
    const before = await rowOf(id);
    b.mock.control({ type: "http", path: f.path, method: f.method, status: 500 });
    await stop(id);
    await runAll();
    b.mock.clearFaults();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    // T95 : une seule ligne ; « non vérifiés » si la panne tombe avant que le nouveau contenu soit trouvé.
    const unchecked = f.path === "/api/playlist" && f.method === "GET" ? 1 : 0;
    expect(leftLogs()).toHaveLength(1 - unchecked);
    expect(uncheckedLogs()).toHaveLength(unchecked);
    expect(contentsOf(id).events).toEqual([]);
    const row = await rowOf(id);
    // Rien d'oublié : tant qu'il est dans Xibo, l'ancien contenu reste noté en base.
    const noted = [row.xiboCampaignId, ...((row.xiboPreviousCampaigns ?? []) as { xiboCampaignId: number }[]).map((p) => p.xiboCampaignId)];
    if (b.mock.state.campaigns.has(old)) expect(noted).toContain(old);
    for (const l of oldLayouts) if (b.mock.state.layouts.has(l)) expect(row.xiboLayoutIds).toContain(l);
    expect(row).toMatchObject({ xiboContentKey: before.xiboContentKey, xiboCampaignId: before.xiboCampaignId });
    // Second arrêt, sans passer à l'écran entre les deux.
    await restart(id);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(leftLogs()).toHaveLength(1 - unchecked);
    expect(uncheckedLogs()).toHaveLength(unchecked);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    for (const l of oldLayouts) expect(b.mock.state.layouts.has(l)).toBe(false);
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 1, playlists: 1, events: [] });
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });
});

describe("QA T93 — isolation : objets au nom de la campagne de A dans le dossier de B", () => {
  it.each(STOPS)("%s chez A (construction partielle) : la playlist, la mise en page et la campagne Xibo plantées chez B restent ; B continue de passer", async (_t, stop) => {
    const { campaign: other } = await createCampaign(b.ctx.b, formA({ name: "Pain chaud", mediaIds: [mB.id], screenIds: [s2.id] }), { data, now: NOW });
    await runAll();
    const { id } = await createdA();
    await failedUpdate(id, { path: "/api/campaign", method: "POST" }, { mediaIds: [m2.id] });
    const folderB = (await findClientFolder(b.xibo, b.ids.B))!;
    const name = `${campaignObjectPrefix(id)}${contentSignature([m2.xiboMediaId!])}`;
    // Mêmes noms que le contenu que A va garder, dans le dossier de B (base restaurée, copie à la main…).
    const playlist = await b.xibo.createPlaylist({ name: `${name}-1`, folderId: folderB.id });
    await b.xibo.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [mB.xiboMediaId!] });
    // Mise en page sous un autre nom (Xibo refuse deux mises en page du même nom), dans le dossier de B.
    const layout = await b.xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist", backgroundColor: "#000000" });
    await b.xibo.editLayout(layout.layoutId, { name: `${name}-1-copie`, folderId: folderB.id });
    const planted = await b.xibo.createCampaign({ name, folderId: folderB.id, layoutIds: [layout.layoutId] });
    const eventsB = await recorded(other.id);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.state.playlists.has(playlist.playlistId)).toBe(true);
    expect(b.mock.state.layouts.has(layout.layoutId)).toBe(true);
    expect(b.mock.state.campaigns.has(planted.campaignId)).toBe(true);
    // A n'a pas adopté la campagne Xibo plantée chez B.
    expect((await rowOf(id)).xiboCampaignId).not.toBe(planted.campaignId);
    expect((await rowOf(id)).xiboLayoutIds).not.toContain(layout.layoutId);
    expect(eventsB).toHaveLength(1);
    expect(b.mock.state.events.get(eventsB[0]!)?.campaignId).toBe((await rowOf(other.id)).xiboCampaignId);
    expectShown(eventsB);
  });
});

describe("QA T93 — isolation entre deux campagnes du même client (mêmes médias)", () => {
  it.each(STOPS)("%s : une mise à jour ratée de la 1re campagne n'efface rien de la 2e (même visuel avant et après)", async (_t, stop, restart) => {
    const { id } = await created(formA({ screenIds: [s1.id] }));
    const { id: other } = await created(formA({ name: "Brunch", screenIds: [s3.id] }));
    const { job } = await updateCampaign(b.ctx.a, other, formA({ name: "Brunch", screenIds: [s3.id], mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    await failedUpdate(id, { path: "/api/campaign", method: "POST" }, { screenIds: [s1.id], mediaIds: [m2.id] });
    const otherRow = await rowOf(other);
    const otherBefore = contentsOf(other);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    if (_t === "pause") {
      expect(contentsOf(other)).toEqual(otherBefore);
      expect(await rowOf(other)).toMatchObject({ xiboCampaignId: otherRow.xiboCampaignId, xiboLayoutIds: otherRow.xiboLayoutIds });
      expectShown(otherBefore.events);
    } else {
      // Client désactivé : la 2e campagne est arrêtée aussi, son contenu gardé pour la reprise.
      expect(contentsOf(other)).toEqual({ ...otherBefore, events: [] });
    }
    await restart(id);
    await runAll();
    if (_t === "pause") await expectCleanRestart(id, [m2], [s1]);
    else {
      await expectCleanRestart(id, [m2], [s1]);
      await expectCleanRestart(other, [m2], [s3]);
    }
  });
});

async function createdA() {
  return created();
}
