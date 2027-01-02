// QA T87a : cas limites du ménage prudent et de l'alerte de l'équipe Tevee.
// - vraies pannes HTTP du Xibo simulé à la seconde relecture : après CHAQUE essai,
//   l'écran a de quoi afficher, un seul événement par écran, aucun contenu en double ;
// - les restes d'un échec partent à la réussite suivante, à la reprise, à la
//   suppression et à la réactivation du client ;
// - rien ne change chez un autre client, rien de nouveau pour le commerçant,
//   aucun nom de client, campagne, média ou écran au journal du worker.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, auditLog, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient, XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let s1: typeof screens.$inferSelect;
let s2: typeof screens.$inferSelect;
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let mB: typeof media.$inferSelect;

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Row = XiboScheduleEvent;
type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];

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

const form = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
});
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const xiboCampaignOf = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.xiboCampaignId!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");
const syncKind = async (id: string) =>
  (await listCampaignRows(b.ctx.a, NOW, { data, library: [] })).find((r) => r.id === id)?.sync?.kind ?? null;

async function created(patch: Form = {}) {
  const { campaign: c } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: c.id, eventIds: await recorded(c.id), old: await xiboCampaignOf(c.id) };
}
async function edit(id: string, patch: Form, afterEachRun?: () => unknown) {
  const { job } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll(afterEachRun);
  return jobRow(job.id);
}
const ignorePut = (path = "/api/schedule/*") =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json" });

type Fault = Omit<Extract<Parameters<Bench["mock"]["control"]>[0], { type: "http" }>, "type" | "path" | "method" | "times">;
/** Vraie panne HTTP de GET /schedule, seulement à la seconde relecture, aux essais voulus (1, 2, 3…). */
function faultSecondCheck(fault: Fault | "expireTokens", when: (n: number) => boolean = () => true) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { count: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    if (f?.displayGroupIds !== undefined && f.eventTypeId !== undefined && when(++seen.count)) {
      b.mock.control(fault === "expireTokens" ? { type: "expireTokens" } : { type: "http", path: "/api/schedule", method: "GET", times: 1, ...fault });
    }
    return list(f);
  });
  return seen;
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
/** Chaque écran a de quoi afficher : son événement vise une campagne qui existe, avec toutes ses mises en page et leurs médias. */
function expectShown(eventIds: number[]) {
  const s = b.mock.state;
  for (const eventId of eventIds) {
    const target = s.campaigns.get(s.events.get(eventId)?.campaignId ?? -1);
    expect(target?.layoutIds.length, `événement ${eventId}`).toBeGreaterThan(0);
    for (const l of target!.layoutIds) expect(s.layouts.has(l), `mise en page ${l}`).toBe(true);
    const name = target!.name!;
    expect([...s.playlists.values()].filter((p) => p.name.startsWith(name)).length, `playlist de ${name}`).toBeGreaterThan(0);
  }
}
const clean = (current: number, eventIds: number[]) => ({ campaigns: [current], layouts: 1, playlists: 1, events: eventIds });

/** Une modification de visuel ignorée, trois essais en panne : en échec, avec des restes dans Xibo. */
async function failedWithLeftovers(patch: Form = {}) {
  const c = await created(patch);
  ignorePut();
  faultSecondCheck({ status: 500 });
  const job = await edit(c.id, { ...patch, mediaIds: [m2.id] });
  expect(job).toMatchObject({ status: "failed", attempts: 3 });
  expect(contentsOf(c.id)).toMatchObject({ layouts: 2, playlists: 2, events: c.eventIds });
  b.mock.clearFaults();
  vi.restoreAllMocks();
  return { ...c, job };
}

describe("QA T87a — seconde relecture en panne : l'écran garde toujours quelque chose", () => {
  it.each<[string, Fault]>([
    ["erreur 500", { status: 500 }],
    ["erreur 503", { status: 503 }],
    ["trop de demandes (429)", { status: 429 }],
    ["accès refusé (403)", { status: 403 }],
    ["adresse introuvable (404)", { status: 404 }],
    ["connexion coupée", { network: true }],
    ["réponse trop lente", { delayMs: 1300 }],
    ["page HTML en 200", { body: "<html>Connexion</html>", contentType: "text/html" }],
    ["réponse coupée en deux", { body: '[{"eventId":', contentType: "application/json" }],
  ])("%s à chaque essai, deux écrans : rien d'effacé, rien en double après chaque essai, puis en échec sans rien affirmer", async (_t, fault) => {
    const { id, eventIds, old } = await created({ screenIds: [s1.id, s3.id] });
    ignorePut();
    const seen = faultSecondCheck(fault);
    const states: string[] = [];
    const job = await edit(id, { mediaIds: [m2.id], screenIds: [s1.id, s3.id] }, async () => {
      expectShown(eventIds);
      for (const e of eventIds) expect(b.mock.state.events.get(e)?.campaignId).toBe(old);
      expect(contentsOf(id)).toEqual({ campaigns: [old, await xiboCampaignOf(id)], layouts: 2, playlists: 2, events: eventIds });
      expect(await recorded(id)).toEqual(eventIds);
      states.push((await syncKind(id)) ?? "à jour");
    });
    expect(job).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.count).toBe(3);
    expect(states).toEqual(["running", "running", "failed"]);
    const open = await openAlerts();
    expect(open).toHaveLength(1);
    expect(open[0]!.message).not.toContain("il a gardé");
  });

  it("un écran prend le visuel, l'autre non : les deux affichent quelque chose à chaque essai, puis ménage complet", async () => {
    const { id, eventIds, old } = await created({ screenIds: [s1.id, s3.id] });
    ignorePut(`/api/schedule/${eventIds[1]}`);
    faultSecondCheck({ status: 502 }, (n) => n <= 2);
    let runs = 0;
    const job = await edit(id, { mediaIds: [m2.id], screenIds: [s1.id, s3.id] }, () => {
      expectShown(eventIds);
      if (++runs < 3) expect(b.mock.state.campaigns.has(old)).toBe(true);
      if (runs === 2) b.mock.clearFaults();
    });
    expect(job).toMatchObject({ status: "succeeded", attempts: 2, error: null });
    expect(contentsOf(id)).toEqual(clean(await xiboCampaignOf(id), eventIds));
    expect(await openAlerts()).toEqual([]);
  });

  it("visuel en doute sur un écran, horaire seul en doute sur l'autre : réessaie, rien d'effacé", async () => {
    const { id, eventIds, old } = await created({ screenIds: [s1.id, s3.id] });
    const [first, second] = eventIds.map((e) => b.mock.state.events.get(e)!);
    const put = b.xibo.updateScheduleEvent.bind(b.xibo);
    vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
      const kept = args[0] === first!.eventId ? { fromDt: first!.fromDt, toDt: first!.toDt } : { campaignId: second!.campaignId };
      const result = await put(...args);
      Object.assign(args[0] === first!.eventId ? first! : second!, kept);
      return result;
    });
    faultSecondCheck({ status: 500 });
    const job = await edit(id, { mediaIds: [m2.id], screenIds: [s1.id, s3.id], startTime: "08:00", endTime: "09:00" }, () => expectShown(eventIds));
    expect(job.status).toBe("failed");
    expect(second!.campaignId).toBe(old);
    expect(contentsOf(id)).toMatchObject({ layouts: 2, events: eventIds });
  });

  it("jeton expiré à la seconde relecture : redemandé, le verdict est prouvé et l'alerte le dit", async () => {
    const { id, eventIds } = await created();
    ignorePut();
    faultSecondCheck("expireTokens");
    expect(await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds))).toMatchObject({ status: "failed", attempts: 3 });
    expect((await openAlerts())[0]!.message).toContain("il a gardé\u00a0: l'ancien visuel.");
  });

  it.each([
    ["panne, panne, preuve", (n: number) => n <= 2, true],
    ["preuve, preuve, panne", (n: number) => n === 3, false],
  ])("%s : l'alerte ne dit que ce que le dernier essai a prouvé", async (_t, when, proved) => {
    const { id, eventIds } = await created();
    ignorePut();
    faultSecondCheck({ status: 500 }, when);
    expect(await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds))).toMatchObject({ status: "failed", attempts: 3 });
    expect((await openAlerts())[0]!.message.includes("il a gardé")).toBe(proved);
  });

  it("nouvelle modification du commerçant pendant les essais en panne : une seule tâche, le dernier visuel gagne, tout est nettoyé", async () => {
    const { id, eventIds } = await created();
    const m3 = await makeMedia("Dessert", b.ids.A);
    ignorePut();
    faultSecondCheck({ status: 500 }, (n) => n === 1);
    const { job } = await updateCampaign(b.ctx.a, id, form({ mediaIds: [m2.id] }), { data, now: NOW });
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await jobRow(job.id)).status).toBe("pending");
    const again = await updateCampaign(b.ctx.a, id, form({ mediaIds: [m3.id] }), { data, now: NOW });
    expect(again.job.id).toBe(job.id);
    b.mock.clearFaults();
    await runAll(() => expectShown(eventIds));
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const current = await xiboCampaignOf(id);
    expect(contentsOf(id)).toEqual(clean(current, eventIds));
    expect(b.mock.state.events.get(eventIds[0]!)?.campaignId).toBe(current);
  });
});

describe("QA T87a — les restes d'un échec partent toujours", () => {
  it("retour à l'ancien visuel : à jour, l'ancien contenu est repris (pas recréé), l'autre est effacé, alerte fermée", async () => {
    const { id, eventIds, old } = await failedWithLeftovers();
    expect(await edit(id, {}, () => expectShown(eventIds))).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(contentsOf(id)).toEqual(clean(old, eventIds));
    expect(await openAlerts()).toEqual([]);
  });

  it("pause : plus rien de programmé ; reprise : un seul contenu, un seul événement", async () => {
    const { id } = await failedWithLeftovers();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    const eventIds = await recorded(id);
    expect(eventIds).toHaveLength(1);
    expect(contentsOf(id)).toEqual(clean(await xiboCampaignOf(id), eventIds));
    expectShown(eventIds);
    expect(await openAlerts()).toEqual([]);
  });

  it.each([
    ["tout de suite", false],
    ["après une pause", true],
  ])("suppression %s : plus rien dans Xibo, la campagne disparaît", async (_t, paused) => {
    const { id } = await failedWithLeftovers({ screenIds: [s1.id, s3.id] });
    if (paused) {
      await pauseCampaign(b.ctx.a, id, { data });
      await runAll();
    }
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 0, playlists: 0, events: [] });
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
  });

  it("client désactivé : plus rien de programmé ; réactivé : ménage fait, un seul événement", async () => {
    const { id } = await failedWithLeftovers();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    const eventIds = await recorded(id);
    expect(eventIds).toHaveLength(1);
    expect(contentsOf(id)).toEqual(clean(await xiboCampaignOf(id), eventIds));
    expectShown(eventIds);
  });

  it("panne pendant le ménage qui suit : la tâche reprend et finit le ménage, l'écran affiche le nouveau visuel", async () => {
    const { id, eventIds } = await failedWithLeftovers();
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500, times: 1 });
    expect(await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds))).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(contentsOf(id)).toEqual(clean(await xiboCampaignOf(id), eventIds));
  });
});

describe("QA T87a — isolation, commerçant et journal", () => {
  it("un autre client avec une campagne du même nom : rien ne bouge chez lui, il ne voit rien et ne peut rien modifier", async () => {
    const other = await createCampaign(b.ctx.b, { ...form(), mediaIds: [mB.id], screenIds: [s2.id] }, { data, now: NOW });
    await runAll();
    const photo = () =>
      structuredClone({ xibo: contentsOf(other.campaign.id), events: [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s2.xiboDisplayGroupId!)) });
    const before = photo();
    expect(before.xibo.events).toHaveLength(1);
    const { id, job } = await failedWithLeftovers();
    expect(photo()).toEqual(before);
    await expect(updateCampaign(b.ctx.b, id, { ...form(), mediaIds: [mB.id], screenIds: [s2.id] }, { data, now: NOW })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    await expect(data.jobs.get(b.ctx.b, job.id)).rejects.toThrow();
    expect(JSON.stringify(await loadClientAlerts(b.ctx.b, b.deps.now(), { data }))).not.toContain(id);
    await expect(loadAdminAlerts(b.ctx.a, { data })).rejects.toThrow();
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(photo()).toEqual(before);
  });

  it.each([
    ["prouvé ignoré", false],
    ["seconde relecture en panne", true],
  ])("%s : le détail n'est écrit que dans l'alerte ; le journal du worker n'a aucun nom", async (_t, outage) => {
    const { id } = await created({ name: "Soirée Zanzibar", screenIds: [s1.id, s3.id] });
    b.logs.length = 0;
    ignorePut();
    if (outage) faultSecondCheck({ status: 500 });
    const console_ = (["log", "info", "warn", "error"] as const).map((k) => vi.spyOn(console, k));
    const job = await edit(id, { name: "Soirée Zanzibar", startTime: "08:00", mediaIds: [m2.id], screenIds: [s1.id, s3.id] });
    expect(job.status).toBe("failed");
    const log = JSON.stringify([b.logs, console_.map((s) => s.mock.calls)]);
    expect(b.logs.length).toBeGreaterThan(0);
    for (const name of ["Zanzibar", "Le Comptoir", "Boulangerie", "Vitrine", "Caisse", "Promo café", "Menu midi", "Gérant", "example.com"]) {
      expect(log, name).not.toContain(name);
    }
    expect(log).not.toContain("il a gardé");

    // Tout ce que le commerçant peut lire.
    const seen = JSON.stringify([
      await data.jobs.list(b.ctx.a, {}),
      await listCampaignRows(b.ctx.a, NOW, { data, library: [] }),
      await loadClientAlerts(b.ctx.a, b.deps.now(), { data }),
      await b.handle.db.select().from(auditLog),
      (await b.handle.db.select().from(alerts)).map((a) => a.details),
    ]);
    expect(seen).not.toMatch(/il a gardé|teamDetail|ancien visuel|ancien horaire|non vérifié|n'a pas pris en compte/);
    expect((await openAlerts())[0]!.message.includes("il a gardé")).toBe(!outage);
  });
});

describe("QA T87a — texte de l'alerte de l'équipe", () => {
  /** Mots de Xibo, chemin d'API, code HTTP, date brute, valeur manquante. */
  const JARGON = /event|événement|schedule|layout|playlist|campagne Xibo|groupe d'écrans|displaygroup|recurrence|priority|\/api|\bGET\b|\bPUT\b|n°|\b[45]\d\d\b|\d{4}-\d{2}-\d{2}|undefined|null|NaN|\?|\b1[78]\d{8}\b/i;
  const detail = async () => {
    const open = await openAlerts();
    expect(open).toHaveLength(1);
    const text = open[0]!.message.split(" en échec\u00a0: ")[1]!;
    expect(text).not.toMatch(JARGON);
    expect(text).toMatch(/^Xibo n'a pas pris en compte la modification, il a gardé\u00a0: .+\.$/);
    return text.slice(text.indexOf("\u00a0: ") + 3, -1);
  };
  const reshape = (f: (seconds: number) => unknown) => {
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (filter: Filter) =>
      (await list(filter)).map((e) => {
        const row = e as unknown as Record<string, unknown>;
        const dates = ["fromDt", "toDt", "recurrenceRange"].map((k) => [k, typeof row[k] === "number" ? f(row[k] as number) : row[k]]);
        return { ...row, ...Object.fromEntries(dates) } as unknown as Row;
      }),
    );
  };
  const paris = (s: number) => new Date(s * 1000).toLocaleString("sv-SE", { timeZone: "Europe/Paris" });

  it.each<[string, (s: number) => unknown]>([
    ["secondes Unix", (s) => s],
    ["secondes en texte", String],
    ["ISO en UTC", (s) => new Date(s * 1000).toISOString()],
    ["heure de Paris écrite", paris],
  ])("dates relues en %s : la même heure de Paris, en été comme en hiver", async (_t, f) => {
    // Premier passage en été (UTC+2), dernier jour en hiver (UTC+1) : deux décalages dans la même phrase.
    const { id } = await created({ startDate: "2027-07-14", endDate: "2027-12-31" });
    reshape(f);
    ignorePut();
    await edit(id, { startDate: "2027-07-15", endDate: "2028-01-31", startTime: "08:00", endTime: "09:00" });
    expect(await detail()).toBe(
      "l'ancien horaire (premier passage\u00a0: début le 14/07/2027 17:00, fin le 14/07/2027 19:00, heure de Paris) et l'ancienne date de fin (31/12/2027)",
    );
  });

  it("toute la journée, un jour de changement d'heure (23 h ou 25 h) : de minuit à minuit", async () => {
    const allDay = (day: string) => ({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: day, endDate: day }) as const;
    for (const [day, next] of [["2027-03-28", "29/03/2027"], ["2027-10-31", "01/11/2027"]] as const) {
      const { id } = await created(allDay(day));
      ignorePut();
      await edit(id, allDay("2027-11-15"));
      expect(await detail()).toBe(
        `l'ancien horaire (premier passage\u00a0: début le ${day.split("-").reverse().join("/")} 00:00, fin le ${next} 00:00, heure de Paris)`,
      );
      b.mock.clearFaults();
      await deleteCampaign(b.ctx.a, id, { data });
      await runAll();
      await b.handle.db.delete(alerts);
    }
  });

  it("deux écrans gardent des choses différentes : tout est dit, une fois chacun", async () => {
    const { id, eventIds } = await created({ screenIds: [s1.id, s3.id] });
    // Le second écran refuse seul une première modification, puis les deux refusent la suivante.
    ignorePut(`/api/schedule/${eventIds[1]}`);
    expect((await edit(id, { screenIds: [s1.id, s3.id], startTime: "10:00" })).status).toBe("failed");
    expect(await detail()).toBe("l'ancien horaire (premier passage\u00a0: début le 01/12/2026 17:00, heure de Paris)");
    b.mock.clearFaults();
    ignorePut();
    await b.handle.db.delete(alerts);
    await edit(id, { screenIds: [s1.id, s3.id], startTime: "08:00" });
    const text = await detail();
    expect(text).toContain("début le 01/12/2026 10:00");
    expect(text).toContain("début le 01/12/2026 17:00");
    expect(text.match(/17:00/g)).toHaveLength(1);
  });

  it("tout change d'un coup, sept jours cochés : phrase entière, jamais coupée", async () => {
    const { id } = await created({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5, 6, 7], screenIds: [s1.id, s3.id] });
    ignorePut();
    await edit(id, {
      frequency: "weekdays", weekdays: [6], startDate: "2026-12-05", endDate: "2027-02-28", startTime: "08:00", endTime: "24:00",
      mode: "rotation", mediaIds: [m2.id], screenIds: [s1.id, s3.id],
    });
    expect(await detail()).toBe(
      "l'ancien horaire (premier passage\u00a0: début le 01/12/2026 17:00, fin le 01/12/2026 19:00, heure de Paris), " +
        "les anciens jours (lundi, mardi, mercredi, jeudi, vendredi, samedi et dimanche), l'ancienne date de fin (31/12/2026), " +
        "l'ancienne priorité et l'ancien visuel",
    );
  });
});
