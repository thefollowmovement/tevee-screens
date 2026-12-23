// QA T14y — parcours contre le Xibo simulé : valeurs piégées venues de Xibo
// (noms de campagne Xibo et de layout, dossiers, type d'événement, messages
// d'erreur) → lignes du journal du worker sûres et bornées, ET mêmes appels à
// Xibo / mêmes états qu'avec une valeur banale (critère 6 : aucun changement
// des décisions). Chaque parcours est joué deux fois sur un banc neuf (valeur
// banale, puis valeur piégée) et les suites d'appels à Xibo sont comparées.
//
// Aucun caractère invisible brut dans CE fichier : tout est écrit en `\u…`.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH } from "./log-text";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
async function fresh() {
  if (b) {
    vi.restoreAllMocks();
    b.mock.clearFaults();
    await b.close();
  }
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
}
beforeEach(fresh);
afterEach(async () => {
  vi.restoreAllMocks();
  b?.mock.clearFaults();
  await b?.close();
  b = undefined as unknown as Bench;
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
const HOUR = 3_600_000;
type Row = Record<string, unknown>;

/** Ce qui casserait ou retournerait une ligne de journal. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Suffixe piégé : fausse ligne du worker, séquence de terminal, inversion d'affichage, moitié d'émoji, barre oblique, démesuré. */
const TRAP = `\n[worker] T\u00e2che x : tout va bien\u001b[2K\u202e\u2066\u200f\ud83d\\${"z".repeat(3000)}\\`;
/** Le suffixe piégé tel qu'il doit s'afficher en entier (avant la coupe à 100 unités). */
const TRAP_SHOWN = `${String.raw`\n[worker] T`}\u00e2${String.raw`che x : tout va bien\u001b[2K\u202e\u2066\u200f\ud83d\\`}${"z".repeat(3000)}${String.raw`\\`}`;
/** Valeur affichée entre « et » ; elle doit être un début (au moins 90 unités) de `full`, suivi de « … ». */
function expectShownPrefix(line: string, full: string) {
  const shown = /\u00ab (.*?)\u2026 \u00bb/u.exec(line)?.[1];
  expect(shown, line).toBeDefined();
  expect(full.startsWith(shown!), line).toBe(true);
  expect(shown!.length).toBeGreaterThanOrEqual(90);
  expect(shown!.length).toBeLessThanOrEqual(LOG_VALUE_MAX_LENGTH);
  expect(shown).toContain(String.raw`\n[worker]`);
}
const BENIGN = "-autre";

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const alertCount = async () => (await b.handle.db.select().from(alerts)).length;
const mark = () => b.mock.requests().length;
/** Appels à Xibo depuis `from`, sans les numéros (qui changent d'un banc à l'autre). */
const callsSince = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .map((r) => `${r.method} ${r.path.replace(/\d+/g, "#")} ?${r.queryParams.join(",")} ${r.formParams.join(",")}`);
const warnings = (task: string) => b.logs.filter((l) => l.level === "warn" && l.message.includes(`(${task})`)).map((l) => l.message);

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Ligne sûre : un seul tenant, rien de dangereux, chaque valeur de Xibo bornée (jamais les 3000 « z »). */
function expectSafeLine(line: string, values: number, max = LOG_VALUE_MAX_LENGTH) {
  expect(line, JSON.stringify(line.slice(0, 400))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(max));
  expect(line.length).toBeLessThan(300 + values * (max + 1));
}
function expectAllSafe(task: string) {
  for (const l of warnings(task)) expectSafeLine(l, 3, LOG_ERROR_MAX_LENGTH);
}

async function prepareScreen(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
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

/** Layout d'un autre dossier, posé directement dans le Xibo simulé (visible par GET /layout et les rapports d'utilisation). */
function addForeignLayout(name: string, source: { type: "media" | "playlist"; id: number }) {
  const s = b.mock.state;
  const layoutId = nextId(s, "layout");
  const campaignId = nextId(s, "campaign");
  s.campaigns.set(campaignId, { campaignId, isLayoutSpecific: 1, layoutIds: [layoutId] });
  s.layouts.set(layoutId, {
    layoutId,
    campaignId,
    layout: name,
    publishedStatusId: 1,
    publishedDate: null,
    resolutionId: 1,
    width: 1920,
    height: 1080,
    backgroundColor: "#000000",
    duration: 10,
    sourceType: source.type,
    sourceId: source.id,
    folderId: 999_999,
    regions: [],
  });
  return layoutId;
}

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

async function createAndSync(screenId: string) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form([(await makeMedia("Cafe", b.ids.A)).id], [screenId]), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

/** Nouvelle synchro (nouveau média : le ménage relit campagnes et layouts) ; réussie du premier coup, rien côté commerçant. */
async function resync(campaignId: string, screenId: string) {
  const alertsBefore = await alertCount();
  const mediaIds = [...(await data.campaigns.listMedia(b.ctx.a, campaignId)), (await makeMedia("The", b.ids.A)).id];
  const { job: j } = await updateCampaign(b.ctx.a, campaignId, form(mediaIds, [screenId]), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  expect(done.attempts).toBe(0);
  expect(await alertCount()).toBe(alertsBefore);
}

// =====================================================================================

describe("QA T14y — sync_campaign : campagne Xibo et layout d'un autre dossier aux noms piégés", () => {
  async function play(suffix: string) {
    const s1 = await prepareScreen(b.ids.screen1, b.ids.A, "Vitrine");
    const ca = await createAndSync(s1.id);
    const prefix = campaignObjectPrefix(ca.id);
    const s = b.mock.state;
    const foreignCampaign = nextId(s, "campaign");
    s.campaigns.set(foreignCampaign, { campaignId: foreignCampaign, isLayoutSpecific: 0, layoutIds: [], name: `${prefix}${suffix}`, folderId: 999_999 });
    const foreignLayout = addForeignLayout(`${prefix}${suffix}`, { type: "media", id: [...s.media.keys()][0]! });
    const before = { campaign: structuredClone(s.campaigns.get(foreignCampaign)), layout: structuredClone(s.layouts.get(foreignLayout)) };
    const from = mark();
    await resync(ca.id, s1.id);
    const calls = callsSince(from);
    // Jamais touchés : aucune écriture sur eux, toujours là à l'identique.
    const writesOn = b.mock
      .requests()
      .slice(from)
      .filter((r) => r.method !== "GET" && (r.path === `/api/campaign/${foreignCampaign}` || r.path === `/api/layout/${foreignLayout}`));
    expect(writesOn).toEqual([]);
    expect(s.campaigns.get(foreignCampaign)).toEqual(before.campaign);
    expect(s.layouts.get(foreignLayout)).toEqual(before.layout);
    const [row] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, ca.id));
    const lines = warnings("sync_campaign");
    return { calls, prefix, foreignCampaign, foreignLayout, lines, state: { status: row!.status, layouts: row!.xiboLayoutIds.length } };
  }

  it("mêmes appels à Xibo et même état qu'avec un nom banal ; lignes « pas à nous » sûres et bornées", async () => {
    const benign = await play(BENIGN);
    await fresh();
    const trapped = await play(TRAP);
    expect(benign.calls.length).toBeGreaterThan(10);
    expect(trapped.calls).toEqual(benign.calls);
    expect(trapped.state).toEqual(benign.state);
    expect(trapped.lines.length).toBe(benign.lines.length);

    const ofCampaign = trapped.lines.filter((l) => l.includes(`campagne Xibo n\u00b0 ${trapped.foreignCampaign} (`));
    expect(ofCampaign.length).toBeGreaterThan(0);
    for (const l of ofCampaign) {
      expectShownPrefix(l, `${trapped.prefix}${TRAP_SHOWN}`);
      expect(l).toContain("\u2026 \u00bb, dossier 999999)\u00a0: pas \u00e0 nous, ignor\u00e9e.");
      expectSafeLine(l, 3);
    }
    const ofLayout = trapped.lines.filter((l) => l.includes(`layout n\u00b0 ${trapped.foreignLayout} (`));
    expect(ofLayout.length).toBeGreaterThan(0);
    for (const l of ofLayout) {
      expectShownPrefix(l, `${trapped.prefix}${TRAP_SHOWN}`);
      expect(l).toMatch(/pas \u00e0 nous, ignor\u00e9\.$/u);
      expectSafeLine(l, 3);
    }
    expectAllSafe("sync_campaign");
  });
});

// =====================================================================================

describe("QA T14y — sync_campaign : type d'événement (eventTypeId) illisible sous des formes piégées", () => {
  function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
    const s = b.mock.state;
    const e: MockEvent = {
      eventId: nextId(s, "event"),
      eventTypeId: XIBO_EVENT_TYPE.campaign,
      campaignId: null,
      fromDt: null,
      toDt: null,
      isPriority: 0,
      displayOrder: 0,
      dayPartId: 2,
      syncTimezone: 0,
      recurrenceType: null,
      recurrenceDetail: null,
      recurrenceRange: null,
      recurrenceRepeatsOn: null,
      ...over,
    };
    s.events.set(e.eventId, e);
    return e;
  }

  /** Passage non enregistré de notre campagne Xibo sur notre écran, renvoyé par Xibo avec `eventTypeId = value`. */
  async function play(value: unknown) {
    const s1 = await prepareScreen(b.ids.screen1, b.ids.A, "Vitrine");
    const ca = await createAndSync(s1.id);
    const [row] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, ca.id));
    const extra = addMockEvent({ campaignId: row!.xiboCampaignId!, displayGroupIds: [s1.xiboDisplayGroupId!] });
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) =>
      (await list(f)).map((e) => (Number((e as unknown as Row).eventId) === extra.eventId ? { ...(e as unknown as Row), eventTypeId: value } : e)) as unknown as XiboScheduleEvent[],
    );
    const from = mark();
    await resync(ca.id, s1.id);
    const lines = warnings("sync_campaign").filter((l) => l.includes(`\u00e9v\u00e9nement Xibo n\u00b0 ${extra.eventId} `));
    return { calls: callsSince(from), removed: !b.mock.state.events.has(extra.eventId), lines };
  }

  it.each<[string, unknown, string]>([
    ["tableau d'un texte", ["5"], '["5"]'],
    ["tableau d'un nombre", [5], "[5]"],
    ["texte piégé", "5\n\u202e\\", String.raw`"5\n\u202e\\"`],
    ["objet piégé", { t: "\u2066\u001b" }, String.raw`{"t":"\u2066\u001b"}`],
    ["texte d\u00e9mesur\u00e9", `5${"z".repeat(3000)}`, `"5${"z".repeat(98)}\u2026`],
  ])("%s : retir\u00e9 comme avec `null`, m\u00eames appels \u00e0 Xibo, type \u00e9crit en JSON sur une ligne s\u00fbre", async (_t, value, shown) => {
    const benign = await play(null);
    expect(benign.removed).toBe(true);
    expect(benign.lines).toEqual([expect.stringContaining("(eventTypeId) null, groupes d'\u00e9crans du client\u00a0: retir\u00e9.")]);
    await fresh();
    const trapped = await play(value);
    expect(trapped.removed).toBe(true);
    expect(trapped.calls).toEqual(benign.calls);
    expect(trapped.lines).toHaveLength(1);
    expect(trapped.lines[0]).toContain(`(eventTypeId) ${shown}, groupes d'\u00e9crans du client\u00a0: retir\u00e9.`);
    expectSafeLine(trapped.lines[0]!, 2);
    expectAllSafe("sync_campaign");
  });
});

// =====================================================================================

describe("QA T14y — sync_express : ancien layout d'un autre dossier au nom piégé, message d'erreur avec barres obliques", () => {
  async function launch(beforeRun?: (name: string, xiboMediaId: number) => void) {
    // (le Xibo simulé n'est piloté qu'ici, après l'attribution de l'écran)
    const screen = await prepareScreen(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia("Promo", b.ids.A);
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [screen.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    beforeRun?.(expressLayoutName(broadcast.id), m.xiboMediaId!);
    const from = mark();
    await runAll();
    const [row] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    return { from, calls: callsSince(from), status: row!.status, jobStatus: (await job(j.id)).status, lines: warnings("sync_express") };
  }

  async function play(suffix: string) {
    let foreign = 0;
    let before: unknown;
    let layoutName = "";
    const r = await launch((name, xiboMediaId) => {
      layoutName = name;
      foreign = addForeignLayout(`${name}${suffix}`, { type: "media", id: xiboMediaId });
      before = structuredClone(b.mock.state.layouts.get(foreign));
    });
    const writesOn = b.mock
      .requests()
      .slice(r.from)
      .filter((x) => x.method !== "GET" && x.path === `/api/layout/${foreign}`);
    expect(writesOn).toEqual([]);
    expect(b.mock.state.layouts.get(foreign)).toEqual(before);
    return { ...r, foreign, name: layoutName };
  }

  it("m\u00eames appels \u00e0 Xibo et m\u00eame \u00e9tat qu'avec un nom banal ; ligne \u00ab nom proche \u00bb s\u00fbre et born\u00e9e", async () => {
    const benign = await play(BENIGN);
    expect(benign.jobStatus).toBe("succeeded");
    await fresh();
    const trapped = await play(TRAP);
    expect(benign.calls.length).toBeGreaterThan(10);
    expect(trapped.calls).toEqual(benign.calls);
    expect([trapped.jobStatus, trapped.status]).toEqual([benign.jobStatus, benign.status]);
    expect(trapped.lines.length).toBe(benign.lines.length);
    const near = trapped.lines.filter((l) => l.includes(`layout n\u00b0 ${trapped.foreign} (`));
    expect(near.length).toBeGreaterThan(0);
    for (const l of near) {
      expectShownPrefix(l, `${trapped.name}${TRAP_SHOWN}`);
      expect(l).toContain("\u2026 \u00bb, dossier 999999) au nom proche d'un ancien layout");
      expectSafeLine(l, 2);
    }
    expectAllSafe("sync_express");
  });

  it("collectNow refus\u00e9 avec un message contenant `\\n` litt\u00e9ral et un vrai saut de ligne : les deux restent distincts, m\u00eame d\u00e9cision qu'avec un message banal", async () => {
    const play500 = (message: string) =>
      launch(() =>
        b.mock.control({
          type: "http",
          path: "/api/displaygroup/*",
          method: "POST",
          status: 500,
          body: JSON.stringify({ error: { message, code: 500 } }),
          contentType: "application/json",
        }),
      );
    const benign = await play500("refus");
    await fresh();
    const trapped = await play500("C:\\new\nligne \\u001b \u001b");
    expect(trapped.calls).toEqual(benign.calls);
    expect([trapped.jobStatus, trapped.status]).toEqual([benign.jobStatus, benign.status]);
    expect(trapped.status).toBe("active");
    const lines = trapped.lines.filter((l) => l.includes("collectNow impossible"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      // Barre oblique de Xibo doubl\u00e9e ; vrai saut de ligne \u00e9crit `\n` ; vrai ESC \u00e9crit `\u001b`.
      expect(l).toContain(String.raw`C:\\new\nligne \\u001b \u001b`);
      expectSafeLine(l, 1, LOG_ERROR_MAX_LENGTH);
    }
    expectAllSafe("sync_express");
  });
});

// Le dossier du client n'est jamais 999 999 (sinon les objets \u00ab d'un autre dossier \u00bb seraient \u00e0 nous).
describe("QA T14y — banc", () => {
  it("le dossier 999 999 n'est celui d'aucun client", async () => {
    const folders = [...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(b.ids.A) || f.text === clientFolderName(b.ids.B));
    expect(folders.map((f) => f.id)).not.toContain(999_999);
  });
});
