// T72 (QA) : « Peut-être en ce moment » borné, sans jamais mentir dans l'autre
// sens. Même règle d'or que le test QA de T69 (`check`) : les pages rendues sont
// comparées à ce que le Xibo simulé diffuse vraiment, avec le vrai worker. Ici :
// suites de modifications au hasard (graine fixe) avec une panne à n'importe
// quelle étape, refus de Xibo, minuit, changement d'heure, gérant limité.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId, type MockEvent } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, auditLog, campaigns, campaignXiboEvents, clients, expressBroadcasts, jobs, media, restaurants, screens, sessions, userRestaurants, users } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { toParisInputValue } from "@/server/publish/period";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { claimNextJob, runNextJob } from "./jobs/runner";

const state = vi.hoisted(() => ({ headers: new Headers(), cookies: new Map<string, string>(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) => (state.cookies.has(name) ? { name, value: state.cookies.get(name) } : undefined),
    set: (name: string, value: string) => void state.cookies.set(name, value),
    delete: (name: string) => void state.cookies.delete(name),
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const MIN = 60_000;
/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const START = new Date("2026-11-26T09:30:00Z");

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
let ctxA: AccessContext;
let admin: AccessContext;
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", four: "", promo: "", soupe: "", painB: "" };
const db = () => f.handle.db;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now());
  mock = await startMockXibo({ port: 0, collectDelayMs: 5 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t72qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  data = createDataAccess(f.handle.db);
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 8000 }),
    // Essais espacés comme en vrai (30 s, 60 s) : le temps n'avance que sur demande.
    config: { ...DEFAULT_WORKER_CONFIG, storageDir },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  ctxA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
});
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => mock.clearFaults());

/** La boucle du worker, sans faire avancer le temps (un essai raté attend le suivant). */
async function worker() {
  for (let round = 0; round < 12; round++) {
    const created = await scheduleExpressCleanups(deps);
    let ran = 0;
    while (await runNextJob(deps, JOB_HANDLERS)) if (++ran > 60) throw new Error("boucle ?");
    if (created === 0 && ran === 0) {
      advance(1000); // deux demandes jamais au même instant (sinon, ordre des tâches au hasard)
      return;
    }
  }
  throw new Error("boucle ?");
}
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
/** Tous les essais, jusqu'à l'échec définitif ou la réussite. */
async function workerToTheEnd() {
  for (let i = 0; i < 4; i++) {
    await worker();
    advance(2 * MIN);
  }
}
const xiboDown = () => mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

async function addMedia(clientId: string, name: string) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "a.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  return (await db().insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
}

beforeEach(async () => {
  vi.setSystemTime(START);
  state.headers = new Headers();
  state.cookies.clear();
  await db().update(clients).set({ active: true });
  for (const table of [expressBroadcasts, jobs, alerts, campaignXiboEvents, campaigns, screens, media, userRestaurants, restaurants, sessions, auditLog]) await db().delete(table);
  await db().update(users).set({ locale: "fr", limitedToRestaurants: false });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  const resto = async (clientId: string, name: string) => (await db().insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  const nation = await resto(f.ids.B, "Nation");
  for (const [key, n, name, clientId, restaurantId] of [
    ["vitrine", 1, "Vitrine", f.ids.A, ids.bastille],
    ["terrasse", 3, "Terrasse", f.ids.A, ids.montmartre],
    ["four", 2, "Four secret", f.ids.B, nation],
  ] as const) {
    const [s] = await db().insert(screens).values({ clientId: null, name, xiboDisplayId: n, online: true, mediaStatus: "up_to_date", lastSeenAt: new Date() }).returning();
    await assignScreen(admin, s!.id, clientId, name, { data, storageDir, restaurantId });
    ids[key] = s!.id;
  }
  await worker();
  expect((await db().select().from(jobs)).map((j) => j.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  ids.promo = await addMedia(f.ids.A, "Promo café");
  ids.soupe = await addMedia(f.ids.A, "Soupe");
  ids.painB = await addMedia(f.ids.B, "Pain secret");
  await as("a");
});

const as = async (who: "a" | "b" | "admin") => void (state.headers = await f.login(who));

// --- Ce que le Xibo simulé diffuse ---------------------------------------------

/** L'événement passe-t-il à cet instant ? (heures murales de Paris ; « tous les jours » ou une seule fois). */
function airs(e: MockEvent, at: Date): boolean {
  const wall = `${toParisInputValue(at).replace("T", " ")}:${at.toISOString().slice(17, 19)}`;
  if (!e.fromDt || !e.toDt || wall < e.fromDt) return false;
  if (!e.recurrenceType) return wall < e.toDt;
  if (e.recurrenceRange && wall > e.recurrenceRange) return false;
  const [from, to, t] = [e.fromDt.slice(11), e.toDt.slice(11), wall.slice(11)];
  return from < to ? t >= from && t < to : t >= from || t < to;
}
/** Campagnes et diffusions express réellement au planning de l'écran, à cet instant (identifiants Tevee). */
async function onAir(screenId: string): Promise<{ id: string; priority: number }[]> {
  const group = (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
  const now = new Date();
  return [...mock.state.events.values()]
    .filter((e) => e.displayGroupIds.includes(group) && airs(e, now))
    .flatMap((e) => {
      const target = [...mock.state.campaigns.values()].find((c) => c.campaignId === e.campaignId);
      const name = target?.name ?? mock.state.layouts.get(target?.layoutIds[0] ?? -1)?.layout ?? "";
      const id = /^tevee-(?:campagne|express)-([0-9a-f-]{36})/.exec(name)?.[1];
      return id ? [{ id, priority: Number(e.isPriority) }] : [];
    })
    .sort((a, b) => b.priority - a.priority);
}

// --- Ce que disent les pages ------------------------------------------------------

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
async function render(page: "ecrans" | "planning" | "campagnes"): Promise<string> {
  const { default: Page } = await (page === "ecrans"
    ? import("@/app/(client)/ecrans/page")
    : page === "planning"
      ? import("@/app/(client)/planning/page")
      : import("@/app/(client)/campagnes/page"));
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
interface Said {
  html: string;
  lines: string[];
  cards: Record<string, string>;
}
async function home(): Promise<Said> {
  const html = await render("ecrans");
  return {
    html,
    lines: [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => text(m[0])),
    cards: Object.fromEntries(
      [...html.matchAll(/<article data-testid="carte-ecran".*?<\/article>/g)].map(([card]) => [
        text(/<h[23][^>]*>(.*?)<\/h[23]>/.exec(card)![1]!),
        text(/<p data-testid="contenu-ecran"[^>]*>(.*?)<\/p>/.exec(card)![1]!),
      ]),
    ),
  };
}
const SCREENS_A = () => [["Vitrine", ids.vitrine], ["Terrasse", ids.terrasse]] as const;

/**
 * Règle d'or : rien d'affirmé qui soit faux par rapport au Xibo simulé.
 * « Rien » / « Diffuse n éléments » → aucun passage prioritaire ; « Au programme » → il passe
 * vraiment ; « En cours » → passe sur un écran au moins ; « Pas lancée » / « En préparation » → nulle part.
 */
async function check(names: Record<string, string>): Promise<Said> {
  const said = await home();
  const air: Record<string, string[]> = {};
  for (const [screen, id] of SCREENS_A()) {
    if (said.cards[screen] === undefined) continue;
    const rows = await onAir(id);
    const hasContent = /^Diffuse/.test(said.cards[screen]!);
    air[screen] = rows.filter((r) => !hasContent || r.priority > 0).map((r) => names[r.id] ?? r.id);
    const card = said.cards[screen]!;
    const sure = /^Au programme en ce moment : (.*)$/.exec(card);
    const context = `${screen} : « ${card} », Xibo simulé : ${JSON.stringify(air[screen])}`;
    if (sure) expect(air[screen]!.some((n) => sure[1]!.includes(n)), context).toBe(true);
    else if (!card.startsWith("Peut-être")) expect(air[screen], context).toEqual([]);
  }
  for (const line of said.lines) {
    const name = Object.values(names).find((n) => line.includes(n));
    if (!name) continue;
    // Une ligne ne parle que des écrans qu'elle nomme (un écran retiré se lit sur sa carte).
    const everywhere = Object.entries(air).flatMap(([screen, list]) => (line.includes(screen) ? list : []));
    const context = `« ${line} », Xibo simulé : ${JSON.stringify(air)}`;
    if (/ En cours( |$)/.test(line)) expect(everywhere, context).toContain(name);
    if (/N'a pas pu être lancée| En préparation/.test(line)) expect(everywhere, context).not.toContain(name);
  }
  return said;
}

const rule = (name: string, startTime: string, endTime: string, over: Partial<CampaignFormInput> = {}): CampaignFormInput =>
  ({
    name,
    mediaIds: [ids.promo],
    screenIds: [ids.vitrine, ids.terrasse],
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime,
    endTime,
    startDate: "2026-11-26",
    endDate: null,
    mode: "replace",
    ...over,
  }) as CampaignFormInput;
const create = async (input: CampaignFormInput) => (await createCampaign(ctxA, input, { data, now: new Date() })).campaign.id;
const launch = async (screenIds: string[], minutes = 60, mediaId = ids.promo) =>
  (await createExpressBroadcast(ctxA, { mediaId, screenIds, endsAt: new Date(Date.now() + minutes * MIN) }, { data, now: new Date() })).broadcast.id;


const maybe = (name: string) => `Peut-être en ce moment : ${name} (mise à jour de l'écran pas encore confirmée)`;
const NOTHING = "Rien pour l'instant";
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const lost = (method: "POST" | "PUT" | "DELETE") =>
  mock.control({ type: "http", path: method === "POST" ? "/api/schedule" : "/api/schedule/*", method, afterHandler: true, status: 500, times: 1 });
const refused = (method: "POST" | "PUT", times = 100) =>
  mock.control({ type: "http", path: method === "POST" ? "/api/schedule" : "/api/schedule/*", method, status: 422, times });
const update = (id: string, input: CampaignFormInput) => updateCampaign(ctxA, id, input, { data, now: new Date() });

describe("modification refusée par Xibo (réponse claire, 422)", () => {
  // DÉFAUT (tour 1) : `writeNoted` remet `airing: []` (« tous les passages sont retirés ») alors que rien
  // n'a été retiré ; `mayAirNow` oublie alors tout ce qui précède. Corrigé → retirer `.fails`.
  it.fails("changement d'heures refusé, jamais relancé : le doute s'arrête avec l'ancien horaire", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    refused("PUT");
    await update(id, rule("Matinée", "18:00", "20:00"));
    await workerToTheEnd();
    expect((await check(n)).cards.Vitrine).toBe(maybe("Matinée"));
    at("2026-11-26T13:00:00Z"); // 14:00 : ni l'ancien horaire, ni le nouveau
    expect((await check(n)).cards.Vitrine).toBe(NOTHING);
  });

  /** Écrans traités par le worker dans l'ordre de leurs identifiants (au hasard) : l'écran ajouté est choisi par sa place. */
  const perdu = async (place: "first" | "last") => {
    const added = ids.vitrine < ids.terrasse === (place === "first") ? "vitrine" : "terrasse";
    const other = added === "vitrine" ? ids.terrasse : ids.vitrine;
    const id = await create(rule("Matinée", "09:00", "12:00", { screenIds: [other] }));
    const n = { [id]: "Matinée" };
    await worker();
    lost("POST"); // écran ajouté : passage créé, réponse perdue
    await update(id, rule("Matinée", "09:00", "12:00"));
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    await workerToTheEnd();
    expect(await onAir(ids[added])).toHaveLength(1);
    const card = async () => (await check(n)).cards[added === "vitrine" ? "Vitrine" : "Terrasse"];
    expect(await card()).toBe(maybe("Matinée"));
    mock.clearFaults();
    refused("PUT");
    await update(id, rule("Matinée", "18:00", "20:00"));
    await workerToTheEnd();
    expect(await onAir(ids[added])).toHaveLength(1); // passe toujours
    expect(await card()).toBe(maybe("Matinée"));
  };
  it("écran ajouté à la réponse perdue, traité en premier, puis modification refusée : le passage perdu reste un doute", () => perdu("first"));
  // DÉFAUT (tour 1), même cause : la carte dit « Rien pour l'instant » alors que la campagne passe. Corrigé → retirer `.fails`.
  it.fails("écran ajouté à la réponse perdue, traité en second, puis modification refusée sur le premier : pareil", () => perdu("last"));
});

describe("minuit et changements d'heure, modification en panne jamais relancée", () => {
  it("22:00 – minuit déplacée au matin : « Peut-être » jusqu'à 23:59:59, « Rien » à 00:00, et rien le matin", async () => {
    at("2026-11-26T22:30:00Z");
    const id = await create(rule("Nuit", "22:00", "24:00"));
    const n = { [id]: "Nuit" };
    await worker();
    xiboDown();
    await update(id, rule("Nuit", "09:00", "10:00"));
    await workerToTheEnd();
    for (const [when, card] of [
      ["2026-11-26T22:59:59.999Z", maybe("Nuit")],
      ["2026-11-26T23:00:00Z", NOTHING],
      ["2026-11-27T08:30:00Z", NOTHING],
      ["2026-11-27T20:59:59Z", NOTHING],
      ["2026-11-27T21:00:00Z", maybe("Nuit")],
    ] as const) {
      at(when);
      expect((await check(n)).cards, when).toEqual({ Vitrine: card, Terrasse: card });
    }
  });

  // Fin à 04:00 : hors de l'heure répétée (limite connue, T10a / decisions.md).
  it.each([
    ["octobre", "2027-10-31", "2027-10-30T22:00:00Z", 8],
    ["mars", "2027-03-28", "2027-03-27T23:00:00Z", 6],
  ])("nuit de %s, demi-heure par demi-heure : jamais « Rien » pendant l'ancien horaire, jamais de doute en dehors", async (_month, day, midnight, hours) => {
    vi.setSystemTime(new Date(Date.parse(midnight) - 60 * MIN));
    await as("a");
    const id = await create(rule("Nuit", "01:00", "04:00", { startDate: day }));
    const n = { [id]: "Nuit" };
    await worker();
    xiboDown();
    await update(id, rule("Nuit", "12:00", "14:00", { startDate: day }));
    await workerToTheEnd();
    for (let half = 0; half < hours * 2; half++) {
      vi.setSystemTime(new Date(Date.parse(midnight) + half * 30 * MIN));
      const wall = toParisInputValue(new Date()).slice(11);
      expect((await check(n)).cards.Vitrine, wall).toBe(wall >= "01:00" && wall < "04:00" ? maybe("Nuit") : NOTHING);
    }
  });
});

describe("gérant limité à un restaurant", () => {
  it("ancien horaire d'un écran de l'autre restaurant : aucun doute chez lui, aucun nom", async () => {
    const id = await create(rule("Secrète", "09:00", "12:00", { screenIds: [ids.terrasse] }));
    await worker();
    xiboDown();
    // Déplacée sur son écran, mais rien n'a été envoyé : seul Montmartre diffuse encore.
    await update(id, rule("Secrète", "18:00", "20:00", { screenIds: [ids.vitrine] }));
    await workerToTheEnd();
    expect((await check({ [id]: "Secrète" })).cards).toEqual({ Vitrine: NOTHING, Terrasse: maybe("Secrète") });
    await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db().insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    await as("a");
    const said = await check({ [id]: "Secrète" });
    expect(said.cards).toEqual({ Vitrine: NOTHING });
    expect(said.html).not.toMatch(/Terrasse|Montmartre|Peut-être en ce moment/);
  });
});

describe("tâches créées au même instant", () => {
  it("la plus ancienne d'abord ; à date égale la moins essayée, puis l'identifiant ; une reprise prévue plus tard attend", async () => {
    await db().delete(jobs);
    const now = Date.now();
    const job = (n: number, ago: number, over: Partial<typeof jobs.$inferInsert> = {}) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      type: "sync_campaign" as const,
      clientId: f.ids.A,
      createdByRole: "system" as const,
      createdAt: new Date(now - ago),
      payload: {},
      ...over,
    });
    await db().insert(jobs).values([
      job(5, 1000),
      job(1, 1000, { attempts: 1 }),
      job(4, 1000),
      job(2, 1000, { runAfter: new Date(now + MIN) }),
      job(9, 2000, { attempts: 2 }),
    ]);
    const order: string[] = [];
    for (let claimed = await claimNextJob(deps); claimed; claimed = await claimNextJob(deps)) order.push(claimed.id.slice(-1));
    expect(order).toEqual(["9", "4", "5", "1"]);
  });

  it.each(["ancienne d'abord", "nouvelle d'abord"])("diffusion express remplacée, %s : seule la nouvelle passe", async (which) => {
    const a = await launch([ids.vitrine]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine], 60, ids.soupe);
    const queued = (await db().select().from(jobs)).filter((j) => j.status === "pending");
    expect(queued.map((j) => j.payload.broadcastId).sort()).toEqual([a, b].sort());
    expect(queued[0]!.createdAt).toEqual(queued[1]!.createdAt);
    const first = which === "ancienne d'abord" ? a : b;
    for (const j of queued) {
      const id = `${j.payload.broadcastId === first ? "0" : "f"}0000000-0000-4000-8000-000000000000`;
      await db().update(jobs).set({ id }).where(and(eq(jobs.id, j.id), eq(jobs.status, "pending")));
    }
    const n = { [a]: "Diffusion express : Promo café", [b]: "Diffusion express : Soupe" };
    await runNextJob(deps, JOB_HANDLERS);
    await check(n);
    await worker();
    expect((await check(n)).cards.Vitrine).toBe("Au programme en ce moment : Diffusion express : Soupe");
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([b]);
  });
});

describe("suites de modifications au hasard, panne à n'importe quelle étape", () => {
  const WINDOWS = [["09:00", "12:00"], ["11:00", "15:00"], ["14:00", "16:00"], ["18:00", "24:00"]] as const;
  const HOURS = ["07:30", "08:30", "10:30", "12:30", "13:30", "15:30", "17:30", "22:30"]; // UTC, heures montantes
  // Autres suites à la main : T72_SEEDS=5,6,7 npx vitest run <ce fichier> -t graine
  const SEEDS = (process.env.T72_SEEDS ?? "2,3,4").split(",").map(Number);

  it.each(SEEDS)("graine %i, pannes et réponses perdues : rien de faux, et jamais un doute hors des horaires envoyés", (seed) => play(seed, false), 120_000);
  // DÉFAUT (tour 1), même cause que plus haut. Corrigé → retirer `.fails`.
  it.fails("graine 1, refus de Xibo en plus : pareil", () => play(1, true), 120_000);

  async function play(seed: number, refusals: boolean) {
    let x = seed * 7919;
    const rnd = (n: number) => {
      x = (x * 1103515245 + 12345) % 2147483648;
      return Math.floor((x / 2147483648) * n);
    };
    const pick = <T,>(list: readonly T[]): T => list[rnd(list.length)]!;
    const journal: string[] = [];
    let win = pick(WINDOWS);
    /** Horaires demandés depuis la dernière mise à jour réussie (elle comprise). */
    let asked: (readonly [string, string])[] = [win];
    const input = () =>
      rule("Matinée", win[0], win[1], { screenIds: pick([[ids.vitrine], [ids.terrasse], [ids.vitrine, ids.terrasse]]), mediaIds: [pick([ids.promo, ids.soupe])] });
    const id = await create(input());
    const n = { [id]: "Matinée" };
    let [day, hour] = [26, 2];
    for (let step = 0; step < 14; step++) {
      const fault = pick(["none", "none", "down", "POST", "PUT", "DELETE", "late", "refusePUT", "refusePOST"] as const);
      mock.clearFaults();
      if (fault === "down") xiboDown();
      else if (fault === "late") mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000, skip: rnd(12) });
      else if (fault === "refusePUT" || fault === "refusePOST") {
        const times = 1 + rnd(3);
        if (refusals) refused(fault === "refusePUT" ? "PUT" : "POST", times);
      }
      else if (fault !== "none") lost(fault);
      const op = pick(["update", "update", "update", "pause", "resume", "nothing"] as const);
      if (op === "update") {
        win = pick(WINDOWS);
        await update(id, input());
      } else if (op === "pause") await pauseCampaign(ctxA, id, { data }).catch(() => undefined);
      else if (op === "resume") await resumeCampaign(ctxA, id, { data, now: new Date() }).catch(() => undefined);
      asked.push(win);
      const run = pick(["one", "all", "lostThenDown", "none"] as const);
      journal.push(`${new Date().toISOString().slice(5, 16)} ${op} ${win.join("-")} panne=${fault} worker=${run}`);
      if (run === "one") await runNextJob(deps, JOB_HANDLERS);
      else if (run === "all") await workerToTheEnd();
      else if (run === "lostThenDown") {
        await runNextJob(deps, JOB_HANDLERS);
        xiboDown();
        await workerToTheEnd();
      }
      const rows = (await db().select().from(jobs)).filter((j) => j.payload.campaignId === id);
      rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      if (rows[0]!.status === "succeeded") asked = [win];
      for (let look = 0; look < 2; look++) {
        const context = `graine ${seed}\n${journal.join("\n")}\nà ${new Date().toISOString()}`;
        let said: Said;
        try {
          said = await check(n);
        } catch (error) {
          throw new Error(`${context}\n${(error as Error).message}`);
        }
        const wall = toParisInputValue(new Date()).slice(11);
        const possible = asked.some(([from, to]) => from <= wall && wall < to);
        for (const card of Object.values(said.cards)) if (card.startsWith("Peut-être")) expect(possible, `${context}\n${card}`).toBe(true);
        hour += 1;
        if (hour >= HOURS.length) [hour, day] = [0, day + 1];
        const next = new Date(`2026-${day > 30 ? "12" : "11"}-${String(day > 30 ? day - 30 : day).padStart(2, "0")}T${HOURS[hour]}:00Z`);
        if (next.getTime() > Date.now()) vi.setSystemTime(next);
      }
    }
  }
});
