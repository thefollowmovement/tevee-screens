// T87a : ménage prudent (l'ancien visuel n'est jamais effacé dans le doute) et
// alerte de l'équipe Tevee qui dit ce que Xibo a gardé. Parcours complets
// contre le Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XiboAuthError, XiboUnavailableError, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let s1: typeof screens.$inferSelect;
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 1234 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café", b.ids.A);
  m2 = await makeMedia("Menu midi", b.ids.A);
  b.deps.sleep = async () => undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
/** Jamais dans l'alerte de l'équipe : vocabulaire interne de Xibo, chemin d'API, code HTTP, numéro d'événement. */
const JARGON = /event|événement|schedule|layout|playlist|campagne Xibo|groupe d'écrans|http|\/api|n°|\b[45]\d\d\b/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).sort((x, y) => x.xiboEventId - y.xiboEventId);
const event = (id: number) => b.mock.state.events.get(id);
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");

async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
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

const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [m1.id],
  screenIds: [s1.id],
  ...patch,
});
const MORNING = { startTime: "08:00", endTime: "09:00" };

async function created(patch: Partial<CampaignFormInput> = {}) {
  const { campaign } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: campaign.id, eventIds: (await recorded(campaign.id)).map((r) => r.xiboEventId) };
}
async function edit(id: string, patch: Partial<CampaignFormInput>) {
  const { job: j } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll();
  return job(j.id);
}
/** Xibo répond `[]` (200) sans appliquer la modification. */
const ignorePut = (path = "/api/schedule/*", times?: number) =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json", ...(times ? { times } : {}) });
const syncState = async (id: string) =>
  (await listCampaignRows(b.ctx.a, NOW, { data, library: [] })).find((r) => r.id === id)?.sync;

type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];
/** Seconde relecture de la vérification : la seule à filtrer par écrans ET par type. */
const isSecondCheck = (f: Filter) => f?.displayGroupIds !== undefined && f.eventTypeId !== undefined;
const down = () => new XiboUnavailableError("Xibo ne répond pas.", { operation: "GET /schedule", status: 503 });
/** La seconde relecture tombe en panne (`times` fois, sinon toujours). */
function breakSecondCheck(times = Infinity, error: () => Error = down) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  let left = times;
  return vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    if (isSecondCheck(f) && left-- > 0) throw error();
    return list(f);
  });
}

/** L'écran a de quoi afficher : son événement vise une campagne qui existe, avec toutes ses mises en page. */
function expectShown(eventId: number, xiboCampaignId: number) {
  expect(event(eventId)).toMatchObject({ campaignId: xiboCampaignId });
  const layoutIds = b.mock.state.campaigns.get(xiboCampaignId)?.layoutIds ?? [];
  expect(layoutIds.length).toBeGreaterThan(0);
  for (const l of layoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
}
/** Tout ce que Xibo a pour cette campagne : campagnes, mises en page, playlists. */
const contentsOf = (id: string) => ({
  campaigns: [...b.mock.state.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId),
  layouts: [...b.mock.state.layouts.values()].filter((l) => l.layout.includes(id)).length,
  playlists: [...b.mock.state.playlists.values()].filter((p) => p.name.includes(id)).length,
});

describe("T87a — visuel peut-être ignoré, seconde relecture en panne", () => {
  it("ignoré : l'ancien visuel reste à l'écran, la tâche réessaie ; accepté ensuite : à jour, ménage fait, aucune alerte", async () => {
    const { id, eventIds } = await created();
    const old = (await row(id)).xiboCampaignId!;
    ignorePut("/api/schedule/*", 1);
    breakSecondCheck(1);
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ mediaIds: [m2.id] }), { data, now: NOW });
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1, error: CAMPAIGN_MESSAGES.failed });
    expectShown(eventIds[0]!, old);
    expect((await syncState(id))?.kind).toBe("running");

    await runAll();
    expect(await job(j.id)).toMatchObject({ status: "succeeded", attempts: 1, error: null });
    const current = (await row(id)).xiboCampaignId!;
    expect(current).not.toBe(old);
    expectShown(eventIds[0]!, current);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1 });
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it("accepté, mais première relecture en cache : jamais d'échec, ménage fait à l'essai suivant", async () => {
    const { id, eventIds } = await created();
    const old = (await row(id)).xiboCampaignId!;
    const before = await b.xibo.listScheduleEvents({});
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    let cached = true;
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
      if (!cached) return list(f);
      if (!isSecondCheck(f)) return before;
      cached = false;
      throw down();
    });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    const current = (await row(id)).xiboCampaignId!;
    expect(current).not.toBe(old);
    expectShown(eventIds[0]!, current);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1 });
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  });

  it.each([
    ["panne", down],
    ["accès refusé", () => new XiboAuthError("Accès refusé.", { status: 403 })],
  ])("ignoré et %s à chaque essai : en échec, l'ancien visuel reste ; mise à jour suivante : ménage fait, alerte fermée", async (_t, error) => {
    const { id, eventIds } = await created();
    const old = (await row(id)).xiboCampaignId!;
    ignorePut();
    const spy = breakSecondCheck(Infinity, error);
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expectShown(eventIds[0]!, old);
    // Rien n'est prouvé : l'alerte ne dit pas que Xibo a gardé quelque chose.
    expect((await openAlerts()).map((a) => a.message)).toEqual([expect.not.stringContaining("il a gardé")]);

    b.mock.clearFaults();
    spy.mockRestore();
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("succeeded");
    const current = (await row(id)).xiboCampaignId!;
    expectShown(eventIds[0]!, current);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1 });
    expect(await openAlerts()).toEqual([]);
  });

  it("visuel pris, horaire seul en doute : comme T86, à jour du premier coup et ménage fait", async () => {
    const { id } = await created();
    const before = await b.xibo.listScheduleEvents({});
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    let put = false;
    const update = b.xibo.updateScheduleEvent.bind(b.xibo);
    vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
      put = true;
      return update(...args);
    });
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
      if (put && isSecondCheck(f)) throw down();
      const rows = await list(f);
      const stale = (e: XiboScheduleEvent) => before.find((o) => o.eventId === e.eventId)!;
      return put ? rows.map((e) => ({ ...e, fromDt: stale(e).fromDt, toDt: stale(e).toDt })) : rows;
    });
    expect(await edit(id, { ...MORNING, mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(contentsOf(id)).toEqual({ campaigns: [(await row(id)).xiboCampaignId], layouts: 1, playlists: 1 });
  });
});

/** L'alerte ouverte : même texte sur la page de l'équipe (deux langues) et dans l'e-mail ; rien pour les commerçants. */
async function expectTeamAlert(kept: string) {
  const text = `Xibo n'a pas pris en compte la modification, il a gardé\u00a0: ${kept}.`;
  const [alert, ...others] = await openAlerts();
  expect(others).toEqual([]);
  expect(alert!.message.endsWith(` en échec\u00a0: ${text}`), alert!.message).toBe(true);
  expect(text).not.toMatch(JARGON);
  for (const locale of ["fr", "en"] as const) {
    expect((await loadAdminAlerts(b.ctx.admin, { data, locale })).alerts.map((a) => a.message)).toEqual([alert!.message]);
  }
  const sent: AlertMail[] = [];
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee-screens@example.com",
  });
  await createAlertNotifier({ config, mailer: { send: async (mail) => void sent.push(mail) } }).run(b.deps);
  // Changement voulu (décision T102c1, docs/decisions.md) : l'e-mail garde l'insécable avant « ; : ? ! »,
  // même texte que la page des alertes ; avant T102c1, `oneLine` de notify.ts la changeait en espace ordinaire.
  expect(sent.map((m) => m.text)).toEqual([expect.stringContaining(text)]);
  expect(sent[0]!.text).not.toContain(text.replaceAll("\u00a0", " "));
  const mine = JSON.stringify(await loadClientAlerts(b.ctx.a, b.deps.now(), { data }));
  expect(mine).toContain(alert!.id);
  expect(mine).not.toMatch(/xibo|gardé|ancien/i);
  expect(JSON.stringify(await loadClientAlerts(b.ctx.b, b.deps.now(), { data }))).not.toContain(alert!.id);
}

describe("T87a — l'alerte de l'équipe Tevee dit ce que Xibo a gardé", () => {
  const HOURS = "l'ancien horaire (premier passage\u00a0: début le 01/12/2026 17:00, fin le 01/12/2026 19:00, heure de Paris)";
  const once = (day: string, startTime: string, endTime: string) =>
    ({ frequency: "once", startDate: day, endDate: day, startTime, endTime }) as const;

  it.each<[string, Partial<CampaignFormInput>, () => Partial<CampaignFormInput>, string]>([
    ["horaire", {}, () => MORNING, HOURS],
    ["fin seule", {}, () => ({ endTime: "20:00" }), "l'ancien horaire (premier passage\u00a0: fin le 01/12/2026 19:00, heure de Paris)"],
    ["répétition", {}, () => ({ frequency: "once", endDate: "2026-12-01" }), "l'ancienne répétition (tous les jours)"],
    [
      "jours",
      { frequency: "weekdays", weekdays: [2, 4] },
      () => ({ frequency: "weekdays", weekdays: [2, 5, 6] }),
      "les anciens jours (mardi et jeudi)",
    ],
    ["date de fin", {}, () => ({ endDate: null }), "l'ancienne date de fin (31/12/2026)"],
    ["priorité", {}, () => ({ mode: "rotation" }), "l'ancienne priorité"],
    ["visuel", {}, () => ({ mediaIds: [m2.id] }), "l'ancien visuel"],
    [
      "plusieurs, sur deux écrans : chaque chose dite une fois",
      {},
      () => ({ ...MORNING, mode: "rotation", mediaIds: [m2.id], screenIds: [s1.id, s3.id] }),
      `${HOURS}, l'ancienne priorité et l'ancien visuel`,
    ],
    // Mars : le passage traverse l'heure sautée. Octobre : 02:30 existe deux fois, l'heure saisie est redite telle quelle.
    [
      "changement d'heure de mars",
      once("2027-03-28", "01:30", "05:00"),
      () => once("2027-03-28", "06:00", "07:00"),
      "l'ancien horaire (premier passage\u00a0: début le 28/03/2027 01:30, fin le 28/03/2027 05:00, heure de Paris)",
    ],
    [
      "changement d'heure d'octobre",
      once("2027-10-31", "02:30", "04:00"),
      () => once("2027-10-31", "06:00", "07:00"),
      "l'ancien horaire (premier passage\u00a0: début le 31/10/2027 02:30, fin le 31/10/2027 04:00, heure de Paris)",
    ],
  ])("campagne, %s", async (_t, first, second, kept) => {
    const { id } = await created({ screenIds: second().screenIds ?? [s1.id], ...first });
    ignorePut();
    const done = await edit(id, second());
    expect(done).toMatchObject({ status: "failed", error: CAMPAIGN_MESSAGES.failed });
    expect(await syncState(id)).toEqual({ kind: "failed", message: CAMPAIGN_MESSAGES.failed });
    expect(JSON.stringify(done)).not.toContain("il a gardé");
    await expectTeamAlert(kept);
  });

  it("diffusion express, écran repris : « les anciens écrans »", async () => {
    const t0 = new Date();
    const launch = async (m: typeof media.$inferSelect, screenIds: string[], now: Date) =>
      (await createExpressBroadcast(b.ctx.a, { mediaId: m.id, screenIds, endsAt: new Date(now.getTime() + 3_600_000) }, { data, now })).broadcast.id;
    const first = await launch(m1, [s1.id, s3.id], t0);
    await runAll();
    const xiboEventId = (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, first)))[0]!.xiboEventId!;
    await launch(m2, [s3.id], new Date(t0.getTime() + 60_000));
    ignorePut(`/api/schedule/${xiboEventId}`);
    await runAll();
    const failed = await b.handle.db.select().from(jobs).where(eq(jobs.status, "failed"));
    expect(failed.map((j) => j.error)).toEqual([EXPRESS_MESSAGES.failed]);
    expect(JSON.stringify(failed)).not.toContain("il a gardé");
    await expectTeamAlert("les anciens écrans");
  });
});
