// T69 (QA) : ce que disent « Mes écrans », « Campagnes » et « Planning »,
// comparé à ce que le Xibo simulé diffuse réellement, avec le vrai worker et
// des pannes injectées. Parcours : service → base → worker → Xibo simulé →
// pages rendues. À chaque étape, `check()` compare la carte de chaque écran et
// le bloc « Aujourd'hui » à ce qui passe vraiment : jamais une affirmation fausse.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId, type MockEvent } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { setClientActive } from "@/server/admin/management";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, auditLog, campaigns, campaignXiboEvents, clients, expressBroadcasts, jobs, media, restaurants, screenItems, screens, sessions, userRestaurants, users } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { toParisInputValue } from "@/server/publish/period";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";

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
let ctxB: AccessContext;
let admin: AccessContext;
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", four: "", promo: "", soupe: "", painB: "" };
const db = () => f.handle.db;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now());
  mock = await startMockXibo({ port: 0, collectDelayMs: 5 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t69qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  data = createDataAccess(f.handle.db);
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 800 }),
    // Essais espacés comme en vrai (30 s, 60 s) : le temps n'avance que sur demande.
    config: { ...DEFAULT_WORKER_CONFIG, storageDir },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  ctxA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctxB = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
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
  for (let round = 0; round < 10; round++) {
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
  const everywhere = Object.values(air).flat();
  for (const line of said.lines) {
    const name = Object.values(names).find((n) => line.includes(n));
    if (!name) continue;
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

const F = CAMPAIGN_MESSAGES.failed;

describe("campagne : pages comparées au Xibo simulé", () => {
  it("création en panne : en préparation, puis pas lancée, puis en cours une fois réussie", async () => {
    xiboDown();
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    expect((await check(n)).lines[0]).toMatch(/En préparation Mise à jour des écrans en cours…$/);
    await worker();
    expect((await check(n)).lines[0]).toMatch(/En préparation/);
    await workerToTheEnd();
    const failed = await check(n);
    expect(failed.lines[0]).toContain(`N'a pas pu être lancée ${F}`);
    expect(failed.cards).toEqual({ Vitrine: "Rien pour l'instant", Terrasse: "Rien pour l'instant" });
    expect(text(await render("campagnes"))).toContain(F);
    mock.clearFaults();
    await updateCampaign(ctxA, id, rule("Matinée", "09:00", "12:00"), { data, now: new Date() });
    await worker();
    const ok = await check(n);
    expect(ok.lines[0]).toMatch(/En cours$/);
    expect(ok.cards).toEqual({ Vitrine: "Au programme en ce moment : Matinée", Terrasse: "Au programme en ce moment : Matinée" });
    expect(text(await render("campagnes"))).not.toContain(F);
  });

  // DÉFAUT CONNU. Non bloquant (rare) : réponse de Xibo perdue puis panne totale ; `resultUncertain` ne garde que le dernier essai. Corrigé → retirer `.fails`.
  it.fails("création à moitié faite (un écran sur deux, réponse perdue comprise) : jamais d'affirmation fausse", async () => {
    // Premier événement créé, réponse perdue ; puis panne totale.
    mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await check(n);
    await workerToTheEnd();
    await check(n);
  });

  it("modification (contenu) en panne : l'ancienne version passe encore, puis à jour", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await updateCampaign(ctxA, id, rule("Matinée", "09:00", "12:00", { mediaIds: [ids.soupe] }), { data, now: new Date() });
    await worker();
    expect((await check(n)).lines[0]).toMatch(/Mise à jour Mise à jour des écrans en cours…$/);
    await workerToTheEnd();
    const failed = await check(n);
    expect(failed.lines[0]).toContain(`Pas à jour ${F} La campagne passe peut-être encore`);
    expect(failed.cards.Vitrine).toMatch(/^Peut-être en ce moment : Matinée/);
  });

  // DÉFAUT CONNU. BLOQUANT (T69, tour 1) : `load.ts` ne signale les anciens passages que si la tâche est en échec, pas pendant les essais. Corrigé → retirer `.fails`.
  it.fails("campagne déplacée à ce soir, en panne : la carte ne dit pas « Rien » tant que l'ancien passage est là", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await updateCampaign(ctxA, id, rule("Matinée", "18:00", "20:00"), { data, now: new Date() });
    await worker();
    await check(n);
  });

  it("campagne déplacée à ce soir, échec définitif : « Peut-être »", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await updateCampaign(ctxA, id, rule("Matinée", "18:00", "20:00"), { data, now: new Date() });
    await workerToTheEnd();
    const said = await check(n);
    expect(said.cards.Vitrine).toMatch(/^Peut-être en ce moment : Matinée/);
    expect(said.lines[0]).toContain(`À venir ${F}`);
  });

  // DÉFAUT CONNU. BLOQUANT (T69, tour 1) : même cause, et cette attente peut durer 15 min. Corrigé → retirer `.fails`.
  it.fails("campagne déplacée à ce soir avec un design encore en préparation (attente jusqu'à 15 min) : pareil", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    const xiboMediaId = (await db().select().from(media).where(eq(media.id, ids.soupe)))[0]!.xiboMediaId!;
    mock.control({ type: "mediaReleased", mediaId: xiboMediaId, released: 0 });
    await updateCampaign(ctxA, id, rule("Matinée", "18:00", "20:00", { mediaIds: [ids.soupe] }), { data, now: new Date() });
    await worker();
    expect((await db().select().from(jobs)).some((j) => j.type === "sync_campaign" && j.status === "waiting")).toBe(true);
    await check(n);
  });

  // DÉFAUT CONNU. BLOQUANT (T69, tour 1) : même cause. Corrigé → retirer `.fails`.
  it.fails("écran retiré de la campagne, en panne : pareil pour l'écran retiré", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await updateCampaign(ctxA, id, rule("Matinée", "09:00", "12:00", { screenIds: [ids.vitrine] }), { data, now: new Date() });
    await worker();
    await check(n);
  });

  it("pause, reprise et suppression en panne puis réussies", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    xiboDown();
    await pauseCampaign(ctxA, id, { data });
    await check(n);
    await workerToTheEnd();
    expect((await check(n)).cards.Vitrine).toMatch(/^Peut-être en ce moment : Matinée/);
    mock.clearFaults();
    await pauseCampaign(ctxA, id, { data }).catch(() => undefined);
    await resumeCampaign(ctxA, id, { data, now: new Date() });
    await worker();
    expect((await check(n)).lines[0]).toMatch(/En cours$/);
    await pauseCampaign(ctxA, id, { data });
    await worker();
    expect((await check(n)).cards.Vitrine).toBe("Rien pour l'instant");
    xiboDown();
    await resumeCampaign(ctxA, id, { data, now: new Date() });
    expect((await check(n)).lines[0]).toMatch(/En préparation/);
    await workerToTheEnd();
    expect((await check(n)).lines[0]).toMatch(/N'a pas pu être lancée/);
    mock.clearFaults();
    await updateCampaign(ctxA, id, rule("Matinée", "09:00", "12:00"), { data, now: new Date() });
    await worker();
    xiboDown();
    await deleteCampaign(ctxA, id, { data });
    await check(n);
    await workerToTheEnd();
    expect((await check(n)).cards.Vitrine).toMatch(/^Peut-être en ce moment : Matinée/);
    mock.clearFaults();
    await deleteCampaign(ctxA, id, { data });
    await worker();
    const gone = await check(n);
    expect(gone.cards.Vitrine).toBe("Rien pour l'instant");
    expect(gone.lines).toEqual([]);
  });

  // DÉFAUT CONNU. Non bloquant : le mode d'avant (« remplace ») n'est pas connu de la base, la carte dit « Diffuse 1 élément ». Corrigé → retirer `.fails`.
  it.fails("contenu habituel présent, « remplace » passé en « dans la rotation » en panne", async () => {
    await db().insert(screenItems).values([{ screenId: ids.vitrine, mediaId: ids.soupe, position: 0 }]);
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    expect((await check(n)).cards.Vitrine).toBe("Au programme en ce moment : Matinée");
    xiboDown();
    await updateCampaign(ctxA, id, rule("Matinée", "09:00", "12:00", { mode: "rotation" }), { data, now: new Date() });
    await workerToTheEnd();
    await check(n);
  });

  it("jeton expiré et délai : repris tout seuls, état juste ensuite", async () => {
    mock.control({ type: "expireTokens" });
    mock.control({ type: "http", path: "/api/campaign", delayMs: 1500, times: 1 });
    const id = await create(rule("Matinée", "09:00", "12:00"));
    await worker();
    await check({ [id]: "Matinée" });
    await workerToTheEnd();
    expect((await check({ [id]: "Matinée" })).lines[0]).toMatch(/En cours$/);
  });
});

describe("diffusion express : pages comparées au Xibo simulé", () => {
  const X = "Diffusion express : Promo café";
  const Y = "Diffusion express : Soupe";

  it("lancement en panne : préparation, puis plus aucune ligne « En cours » ; carte juste", async () => {
    xiboDown();
    const id = await launch([ids.vitrine]);
    const n = { [id]: X };
    expect((await check(n)).lines[0]).toMatch(/En préparation$/);
    await workerToTheEnd();
    const said = await check(n);
    expect(said.lines).toEqual([]);
    expect(said.cards.Vitrine).toBe("Rien pour l'instant");
  });

  // DÉFAUT CONNU. Non bloquant (rare) : `resultUncertain` n'est pas lu pour une diffusion express. Corrigé → retirer `.fails`.
  it.fails("événement créé mais réponse perdue, puis panne : la carte ne dit pas « Rien » alors que la diffusion passe", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    const id = await launch([ids.vitrine], 120);
    const n = { [id]: X };
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    await check(n);
    await workerToTheEnd();
    await check(n);
  });

  // DÉFAUT CONNU. BLOQUANT (T69, tour 1) : écran « repris » ignoré par `load.ts` alors que l'ancienne diffusion n'est pas encore retirée. Corrigé → retirer `.fails`.
  it.fails("remplacée par une plus récente pendant une panne : l'ancienne passe encore", async () => {
    const a = await launch([ids.vitrine]);
    await worker();
    expect((await check({ [a]: X })).cards.Vitrine).toBe(`Au programme en ce moment : ${X}`);
    advance(MIN);
    xiboDown();
    const b = await launch([ids.vitrine], 60, ids.soupe);
    const n = { [a]: X, [b]: Y };
    await check(n);
    await workerToTheEnd();
    await check(n);
  });

  // DÉFAUT CONNU. BLOQUANT (T69, tour 1) : même cause, l'ancienne diffusion restant « en cours » sur l'autre écran. Corrigé → retirer `.fails`.
  it.fails("un de ses deux écrans repris pendant une panne : l'ancienne passe encore sur l'écran repris", async () => {
    const a = await launch([ids.vitrine, ids.terrasse]);
    await worker();
    advance(MIN);
    xiboDown();
    const b = await launch([ids.vitrine], 60, ids.soupe);
    const n = { [a]: X, [b]: Y };
    await workerToTheEnd();
    await check(n);
  });

  it("remplacement réussi, puis arrêt en panne, puis arrêt réussi", async () => {
    const a = await launch([ids.vitrine]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine], 60, ids.soupe);
    const n = { [a]: X, [b]: Y };
    await worker();
    expect((await check(n)).cards.Vitrine).toBe(`Au programme en ce moment : ${Y}`);
    xiboDown();
    await cancelExpressBroadcast(ctxA, b, { data, now: new Date() });
    await workerToTheEnd();
    expect((await check(n)).cards.Vitrine).toMatch(/^Peut-être en ce moment : Diffusion express : Soupe/);
    mock.clearFaults();
    advance(15 * MIN);
    await worker();
    expect((await check(n)).cards.Vitrine).toBe("Rien pour l'instant");
  });

  it("par-dessus une campagne : la diffusion d'abord, la campagne ensuite", async () => {
    const c = await create(rule("Matinée", "09:00", "12:00"));
    await worker();
    const x = await launch([ids.vitrine], 30);
    await worker();
    const n = { [c]: "Matinée", [x]: X };
    expect((await check(n)).cards).toEqual({ Vitrine: `Au programme en ce moment : ${X}`, Terrasse: "Au programme en ce moment : Matinée" });
    advance(31 * MIN);
    await worker();
    expect((await check(n)).cards.Vitrine).toBe("Au programme en ce moment : Matinée");
  });
});

describe("client désactivé", () => {
  it("pages fermées pendant la coupure ; à la réactivation, état juste à chaque étape (panne comprise)", async () => {
    const id = await create(rule("Matinée", "09:00", "12:00"));
    const n = { [id]: "Matinée" };
    await worker();
    await setClientActive(admin, f.ids.A, false);
    await worker();
    expect(await onAir(ids.vitrine)).toEqual([]);
    await expect(home()).rejects.toThrow(/redirect|404/);
    await setClientActive(admin, f.ids.A, true);
    await as("a");
    xiboDown();
    expect((await check(n)).lines[0]).toMatch(/En préparation/);
    await worker();
    expect((await check(n)).lines[0]).toMatch(/En préparation/);
    mock.clearFaults();
    await workerToTheEnd();
    expect((await check(n)).lines[0]).toMatch(/En cours$/);
  });
});

describe("qui voit quoi, langue, nuit, changements d'heure", () => {
  it("client B : la page de A ne change pas quand tout échoue chez B, et inversement", async () => {
    const before = text((await home()).html);
    xiboDown();
    const b = await createCampaign(ctxB, rule("Galette secrète", "09:00", "12:00", { mediaIds: [ids.painB], screenIds: [ids.four] }), { data, now: new Date() });
    await createExpressBroadcast(ctxB, { mediaId: ids.painB, screenIds: [ids.four], endsAt: new Date(Date.now() + 60 * MIN) }, { data, now: new Date() });
    await worker();
    vi.setSystemTime(START);
    expect(text((await home()).html)).toBe(before);
    await workerToTheEnd();
    for (const page of ["ecrans", "planning", "campagnes"] as const) {
      const html = await render(page);
      for (const secret of ["secrète", "secret", F, b.campaign.id, ids.four]) expect(html, page).not.toContain(secret);
    }
    await as("b");
    const said = await home();
    expect(said.lines[0]).toContain(`Galette secrète Écrans : Four secret N'a pas pu être lancée ${F}`);
    expect(Object.keys(said.cards)).toEqual(["Four secret"]);
    expect(said.html).not.toMatch(/Vitrine|Terrasse|Bastille|Montmartre/);
  });

  it("gérant limité à Bastille : échecs partagés dits sans rien de Montmartre", async () => {
    const shared = await create(rule("Partagée", "09:00", "12:00"));
    await worker();
    const m = await create(rule("Montée seule", "09:00", "12:00", { screenIds: [ids.terrasse] }));
    xiboDown();
    await updateCampaign(ctxA, shared, rule("Partagée", "09:00", "12:00", { mediaIds: [ids.soupe] }), { data, now: new Date() });
    await launch([ids.terrasse]);
    await workerToTheEnd();
    await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db().insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    await as("a");
    const said = await check({ [shared]: "Partagée" });
    expect(Object.keys(said.cards)).toEqual(["Vitrine"]);
    expect(said.lines).toHaveLength(1);
    expect(said.lines[0]).toContain("Écrans : Vitrine + 1 écran d'un autre restaurant Pas à jour");
    for (const page of ["ecrans", "planning", "campagnes"] as const) {
      const html = await render(page);
      for (const secret of ["Terrasse", "Montmartre", "Montée", "Promo café", m, ids.terrasse]) expect(html, `${page} : ${secret}`).not.toContain(secret);
    }
  });

  it("en anglais : aucun message français dans les états, notes et cartes", async () => {
    await create(rule("Morning", "09:00", "12:00"));
    await worker();
    const id = (await db().select().from(campaigns))[0]!.id;
    xiboDown();
    await updateCampaign(ctxA, id, rule("Morning", "09:00", "12:00", { mediaIds: [ids.soupe] }), { data, now: new Date() });
    await db().update(users).set({ locale: "en" });
    await as("a");
    expect((await home()).lines[0]).toMatch(/Morning Screens: Terrasse, Vitrine Updating Updating your screens/i);
    await workerToTheEnd();
    const said = await home();
    expect(said.lines[0]).toMatch(/Not up to date We couldn't update .* The campaign may still be playing, without your latest changes\.$/);
    expect(said.cards.Vitrine).toBe("Maybe on right now: Morning (screen update not confirmed yet)");
    expect(JSON.stringify(said.lines) + JSON.stringify(said.cards)).not.toMatch(/[éèêàç]|écran|campagne/i);
  });

  it("créneau du soir (22:00 – minuit), modification en panne : juste avant et après minuit", async () => {
    vi.setSystemTime(new Date("2026-11-26T22:30:00Z")); // 23:30
    const id = await create(rule("Nuit", "22:00", "24:00"));
    const x = await launch([ids.terrasse], 60); // jusqu'à 00:30
    const n = { [id]: "Nuit", [x]: "Diffusion express" };
    await worker();
    const live = await check(n);
    expect(live.lines.find((l) => l.includes("Nuit"))).toMatch(/En cours$/);
    expect(live.cards).toEqual({ Vitrine: "Au programme en ce moment : Nuit", Terrasse: "Au programme en ce moment : Diffusion express : Promo café" });
    xiboDown();
    await updateCampaign(ctxA, id, rule("Nuit", "22:00", "24:00", { mediaIds: [ids.soupe] }), { data, now: new Date() });
    await workerToTheEnd();
    expect((await check(n)).lines.find((l) => l.includes("Nuit"))).toContain("Pas à jour");
    vi.setSystemTime(new Date("2026-11-26T23:10:00Z")); // 00:10 le lendemain
    const after = await check(n);
    expect(after.lines).toHaveLength(2);
    expect(after.lines[0]).toMatch(/Diffusion express : Promo café .*En cours$/);
    expect(after.lines[1]).toContain(`Nuit Écrans : Terrasse, Vitrine À venir ${F}`);
    expect(after.cards.Vitrine).not.toMatch(/Au programme/);
    vi.setSystemTime(new Date("2026-11-27T23:10:00Z")); // 00:10 le surlendemain : rien de la veille
    expect((await check(n)).lines.join()).not.toContain("Terminé");
  });

  it.each([
    ["octobre, premier 02:30", "2027-10-31T00:30:00Z", "01:00", "04:00"],
    ["octobre, second 02:30", "2027-10-31T01:30:00Z", "01:00", "04:00"],
    ["mars, 03:10 juste après le saut", "2027-03-28T01:10:00Z", "01:00", "04:00"],
  ])("changement d'heure, %s : en cours, puis modification en panne", async (_cas, at, from, to) => {
    vi.setSystemTime(new Date(at));
    await as("a");
    const day = at.slice(0, 10);
    const id = await create(rule("Dimanche", from, to, { startDate: day }));
    const n = { [id]: "Dimanche" };
    expect((await check(n)).lines[0]).toMatch(/En préparation/);
    await worker();
    expect((await check(n)).lines[0]).toMatch(/En cours$/);
    xiboDown();
    await updateCampaign(ctxA, id, rule("Dimanche", from, to, { startDate: day, mediaIds: [ids.soupe] }), { data, now: new Date() });
    await workerToTheEnd();
    const said = await check(n);
    expect(said.lines[0]).toMatch(/Pas à jour/);
    expect(said.cards.Terrasse).toMatch(/^Peut-être en ce moment : Dimanche/);
  });
});
