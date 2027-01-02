// QA T75b : accueil, anciennes diffusions express dont le retrait n'aboutit pas.
// Deux anciennes à la fois, même média ancien et nouveau, une campagne en dessous,
// gérant d'un seul restaurant, fin des anciennes. Vrai worker contre le Xibo simulé.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId, type MockEvent } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign } from "@/server/campaigns/service";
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
let admin: AccessContext;
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", four: "", promo: "", soupe: "", painB: "" };
const db = () => f.handle.db;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now());
  mock = await startMockXibo({ port: 0, collectDelayMs: 5 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t75bqa-"));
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
async function render(page: "ecrans" | "express"): Promise<string> {
  const { default: Page } = await (page === "ecrans"
    ? import("@/app/(client)/ecrans/page")
    : import("@/app/(client)/diffusion-express/page"));
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
/** Contenu annoncé sur chaque carte de « Mes écrans ». */
async function cards(): Promise<Record<string, string>> {
  const html = await render("ecrans");
  return Object.fromEntries(
    [...html.matchAll(/<article data-testid="carte-ecran".*?<\/article>/g)].map(([card]) => [
      text(/<h[23][^>]*>(.*?)<\/h[23]>/.exec(card)![1]!),
      text(/<p data-testid="contenu-ecran"[^>]*>(.*?)<\/p>/.exec(card)![1]!),
    ]),
  );
}

const launch = async (screenIds: string[], minutes = 60, mediaId = ids.promo) =>
  (await createExpressBroadcast(ctxA, { mediaId, screenIds, endsAt: new Date(Date.now() + minutes * MIN) }, { data, now: new Date() })).broadcast.id;
const SOUPE = "Diffusion express : Soupe";
const CAFE = "Diffusion express : Promo café";
const NOW = "Au programme en ce moment : ";
const MAYBE = " · Peut-être en ce moment : ";
const UNSURE = " (mise à jour de l'écran pas encore confirmée)";
/** Plus aucun retrait n'aboutit : ni l'événement entier, ni un seul de ses écrans (modification). */
const noRemoval = (...methods: string[]) => {
  for (const method of methods.length > 0 ? methods : ["DELETE"]) mock.control({ type: "http", path: "/api/schedule/*", method, status: 500, times: 100_000 });
};

it("deux anciennes pas retirées (trois diffusions de suite) : la nouvelle est sûre, les deux autres « peut-être », chacune une fois ; puis tout rentre dans l'ordre", async () => {
  const the = await addMedia(f.ids.A, "Thé glacé");
  const a = await launch([ids.vitrine]);
  await worker();
  noRemoval();
  advance(MIN);
  const b = await launch([ids.vitrine], 60, ids.soupe);
  await workerToTheEnd();
  const c = await launch([ids.vitrine], 60, the);
  await workerToTheEnd();
  expect((await onAir(ids.vitrine)).map((r) => r.id).sort()).toEqual([a, b, c].sort());
  const line = (await cards()).Vitrine!;
  expect(line.startsWith(`${NOW}Diffusion express : Thé glacé${MAYBE}`)).toBe(true);
  expect(line.endsWith(UNSURE)).toBe(true);
  for (const name of [SOUPE, CAFE, "Thé glacé"]) expect(line.split(name)).toHaveLength(2);
  expect((await cards()).Terrasse).not.toMatch(/Diffusion express/);

  mock.clearFaults();
  for (let i = 0; i < 6 && (await onAir(ids.vitrine)).length > 1; i++) {
    advance(11 * MIN);
    await worker();
  }
  expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([c]);
  expect((await cards()).Vitrine).toBe(`${NOW}Diffusion express : Thé glacé`);
});

it("même média ancien et nouveau : la carte reste juste (la nouvelle est annoncée comme sûre)", async () => {
  const a = await launch([ids.vitrine], 30);
  await worker();
  noRemoval();
  advance(MIN);
  const b = await launch([ids.vitrine], 120);
  await workerToTheEnd();
  expect((await onAir(ids.vitrine)).map((r) => r.id).sort()).toEqual([a, b].sort());
  expect((await cards()).Vitrine).toMatch(new RegExp(`^${NOW}${CAFE}( ·|$)`));
  // L'ancienne a fini (30 min) : elle n'est plus annoncée, même jamais retirée.
  advance(40 * MIN);
  expect((await cards()).Vitrine).toBe(`${NOW}${CAFE}`);
});

it("campagne en dessous : pas annoncée pendant les diffusions, de retour après la fin des deux", async () => {
  await createCampaign(
    ctxA,
    { name: "Menu du jour", mediaIds: [ids.soupe], screenIds: [ids.vitrine], frequency: "daily", weekdays: [], allDay: true, startTime: "", endTime: "", startDate: "2026-11-26", endDate: null, mode: "replace" },
    { data, now: new Date() },
  );
  await worker();
  expect((await cards()).Vitrine).toBe(`${NOW}Menu du jour`);
  await launch([ids.vitrine], 30);
  await worker();
  noRemoval();
  advance(MIN);
  await launch([ids.vitrine], 30, ids.soupe);
  await workerToTheEnd();
  expect((await cards()).Vitrine).toBe(`${NOW}${SOUPE}${MAYBE}${CAFE}${UNSURE}`);
  advance(40 * MIN);
  expect((await cards()).Vitrine).toBe(`${NOW}Menu du jour`);
});

it("gérant d'un seul restaurant : même texte que le franchisé pour une diffusion remplacée partout, et rien de l'écran de l'autre restaurant", async () => {
  await launch([ids.vitrine]);
  const a = await launch([ids.terrasse]);
  await worker();
  noRemoval("DELETE", "PUT");
  advance(MIN);
  const b = await launch([ids.terrasse], 60, ids.soupe);
  await workerToTheEnd();
  expect((await onAir(ids.terrasse)).map((r) => r.id).sort()).toEqual([a, b].sort());
  const terrasse = `${NOW}${SOUPE}${MAYBE}${CAFE}${UNSURE}`;
  expect(await cards()).toEqual({ Vitrine: `${NOW}${CAFE}`, Terrasse: terrasse });
  await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db().insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.montmartre, clientId: f.ids.A });
  expect(await cards()).toEqual({ Terrasse: terrasse });
});

it("remplacée sur un seul de ses deux écrans, sans que la mise à jour aboutisse : « peut-être » sur cet écran seulement, toujours sûre sur l'autre", async () => {
  const a = await launch([ids.vitrine, ids.terrasse]);
  await worker();
  noRemoval("DELETE", "PUT");
  advance(MIN);
  const b = await launch([ids.terrasse], 60, ids.soupe);
  await workerToTheEnd();
  expect((await onAir(ids.terrasse)).map((r) => r.id).sort()).toEqual([a, b].sort());
  expect(await cards()).toEqual({ Vitrine: `${NOW}${CAFE}`, Terrasse: `${NOW}${SOUPE}${MAYBE}${CAFE}${UNSURE}` });
});
