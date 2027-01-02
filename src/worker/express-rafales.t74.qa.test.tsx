// QA T74 : diffusions express lancées, remplacées et arrêtées en rafale, avec un
// Xibo simulé qui tombe ou dont la réponse se perd. Banc repris de
// express-reprises.t74.test.tsx, scénarios écrits à part.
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
import { alerts, auditLog, campaigns, campaignXiboEvents, clients, expressBroadcasts, jobs, media, restaurants, screens, sessions, userRestaurants, users } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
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
let admin: AccessContext;
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", four: "", promo: "", soupe: "", painB: "" };
const db = () => f.handle.db;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now());
  mock = await startMockXibo({ port: 0, collectDelayMs: 5 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t74qa-"));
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
/** Diffusions de la page « Diffusion express » : nom, statut, message, et si elle est dans « En ce moment ». */
async function expressLines() {
  const html = await render("express");
  const history = html.indexOf('id="titre-historique"');
  const part = (line: string, id: string) => {
    const found = new RegExp(`data-testid="${id}"[^>]*>(.*?)<`).exec(line);
    return found ? text(found[1]!) : null;
  };
  return [...html.matchAll(/<li data-testid="diffusion".*?<\/li>/g)].map((m) => ({
    name: text(/<h3[^>]*>(.*?)<\/h3>/.exec(m[0])![1]!),
    status: part(m[0], "statut-diffusion"),
    message: part(m[0], "message-diffusion"),
    now: history === -1 || m.index < history,
  }));
}


const launch = async (screenIds: string[], minutes = 60, mediaId = ids.promo) =>
  (await createExpressBroadcast(ctxA, { mediaId, screenIds, endsAt: new Date(Date.now() + minutes * MIN) }, { data, now: new Date() })).broadcast.id;
const pending = async () => (await db().select().from(jobs)).filter((j) => j.status === "pending");
const NOTHING = "Rien pour l'instant";
/** Le contenu habituel de l'écran (événement « toujours ») est-il programmé ? */
async function usualContent(screenId: string): Promise<boolean> {
  const group = (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
  return [...mock.state.events.values()].some((e) => e.displayGroupIds.includes(group) && Number(e.isPriority) === 0);
}


const views = async (ctx: AccessContext = ctxA) => {
  const o = await expressOverview(ctx, { data, now: new Date() });
  return new Map([...o.current, ...o.upcoming, ...o.recent].map((v) => [v.id, v]));
};
/** Ce qu'on ne doit jamais lire sur une diffusion qui passe vraiment. */
const OFF_AIR = new Set(["failed", "ended", "cancelled", "replaced", "preparing"]);
const random = (seed: number) => {
  let a = seed * 977;
  return (n: number) => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return Math.floor(((a >>> 8) / 2 ** 24) * n);
  };
};
/** Identifiants des tâches en attente remplacés par d'autres, au hasard. */
async function shuffleIds(r: (n: number) => number) {
  for (const j of await pending()) {
    const id = `${Array.from({ length: 8 }, () => r(16).toString(16)).join("")}-0000-4000-8000-${Array.from({ length: 12 }, () => r(16).toString(16)).join("")}`;
    await db().update(jobs).set({ id }).where(eq(jobs.id, j.id));
  }
}

it("trois diffusions de suite sur les mêmes écrans, identifiants mélangés : jamais deux à la fois, la dernière gagne, contenu habituel gardé", async () => {
  for (let seed = 1; seed <= 6; seed++) {
    const r = random(seed);
    await launch([ids.vitrine, ids.terrasse]);
    await worker();
    await launch([ids.vitrine], 60, ids.soupe);
    const last = await launch([ids.vitrine, ids.terrasse], 60, ids.promo);
    await shuffleIds(r);
    while (await runNextJob(deps, JOB_HANDLERS)) {
      for (const s of [ids.vitrine, ids.terrasse]) {
        expect((await onAir(s)).length, `tirage ${seed}`).toBeLessThanOrEqual(1);
        expect(await usualContent(s)).toBe(true);
      }
    }
    for (const s of [ids.vitrine, ids.terrasse]) expect((await onAir(s)).map((e) => e.id)).toEqual([last]);
    advance(MIN);
  }
}, 120_000);

it("la nouvelle échoue pour de bon après le retrait de l'ancienne : écran au contenu habituel, et les pages le disent", async () => {
  const a = await launch([ids.vitrine]);
  await worker();
  const b = await launch([ids.vitrine], 60, ids.soupe);
  mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 100 });
  await workerToTheEnd();
  expect(await onAir(ids.vitrine)).toEqual([]);
  expect(await usualContent(ids.vitrine)).toBe(true);
  const seen = await views();
  expect([seen.get(a)!.statusLabel, seen.get(b)!.statusLabel]).toEqual(["Remplacée", "N'a pas pu être lancée"]);
  expect((await cards()).Vitrine).toBe(NOTHING);
});

it("réponse perdue pendant un remplacement : l'ancienne « Remplacée », la nouvelle « Mise à jour » ; arrêtée à ce moment, jamais « Annulée » tant qu'elle passe", async () => {
  const a = await launch([ids.vitrine]);
  await worker();
  const b = await launch([ids.vitrine], 60, ids.soupe);
  mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
  await worker();
  expect((await onAir(ids.vitrine)).map((e) => e.id)).toEqual([b]);
  let seen = await views();
  expect([seen.get(a)!.statusLabel, seen.get(b)!.statusLabel]).toEqual(["Remplacée", "Mise à jour"]);
  expect((await cards()).Vitrine).toContain("Peut-être en ce moment : Diffusion express : Soupe");
  xiboDown();
  await cancelExpressBroadcast(ctxA, b, { data, now: new Date() });
  await workerToTheEnd();
  expect((await onAir(ids.vitrine)).map((e) => e.id)).toEqual([b]);
  expect((await views()).get(b)!.statusLabel).toBe("Arrêt en cours");
  expect((await cards()).Vitrine).toContain("Soupe");
  mock.clearFaults();
  for (let i = 0; i < 3; i++) {
    advance(11 * MIN);
    await worker();
  }
  expect(await onAir(ids.vitrine)).toEqual([]);
  seen = await views();
  expect(seen.get(b)!.statusLabel).toBe("Annulée");
  expect((await cards()).Vitrine).toBe(NOTHING);
});

it.each([1, 2, 3, 4, 5, 6])("rafale au hasard %i : ce qui passe à l'écran n'est jamais dit fini ou échoué, rien chez l'autre client, et tout se range quand Xibo revient", async (seed) => {
  const r = random(seed * 13 + 5);
  const own = [ids.vitrine, ids.terrasse];
  const names: Record<string, string> = { [ids.vitrine]: "Vitrine", [ids.terrasse]: "Terrasse" };
  const latest: Record<string, string | null> = { [ids.vitrine]: null, [ids.terrasse]: null };
  const launched: string[] = [];
  const otherId = (await createExpressBroadcast({ userId: f.ids.userB, role: "client", clientId: f.ids.B }, { mediaId: ids.painB, screenIds: [ids.four], endsAt: new Date(Date.now() + 600 * MIN) }, { data, now: new Date() })).broadcast.id;
  await worker();
  for (let step = 0; step < 14; step++) {
    mock.clearFaults();
    const fault = r(5);
    if (fault === 1) mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    if (fault === 2) mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 2 });
    if (fault === 3) mock.control({ type: "http", path: "/api/*", status: 503, times: 1 + r(4) });
    const action = r(4);
    const target = r(3) === 2 ? own : [own[r(2)]!];
    if (action <= 1) {
      const id = await launch(target, 300, r(2) ? ids.promo : ids.soupe);
      launched.push(id);
      for (const s of target) latest[s] = id;
    } else if (action === 2 && launched.length > 0) {
      const id = launched.at(-1)!;
      const view = (await views()).get(id);
      if (view?.canCancel) {
        await cancelExpressBroadcast(ctxA, id, { data, now: new Date() });
        for (const s of own) if (latest[s] === id) latest[s] = null;
      }
    }
    await shuffleIds(r);
    await worker();
    const seen = await views();
    const said = await cards();
    for (const s of own) {
      const here = await onAir(s);
      for (const { id } of here) {
        const view = seen.get(id)!;
        const where = `pas ${step}, ${names[s]}, « ${view.statusLabel} », carte « ${said[names[s]!]} »`;
        expect(OFF_AIR.has(view.status), where).toBe(false);
        // Deux à la fois (retrait de l'ancienne en échec) : la carte nomme au moins celle qui est sûre (règle de T69).
        if (here.length === 1) expect(said[names[s]!], where).toContain(view.mediaName);
        else expect(said[names[s]!], where).toContain("Diffusion express : ");
      }
    }
    advance((1 + r(3)) * 30_000);
  }
  // Isolation, dans les deux sens, pages rendues.
  expect(await render("express")).not.toMatch(/Pain secret|Four secret/);
  await as("b");
  expect((await expressLines()).map((l) => [l.name, l.status])).toEqual([["Pain secret", "En cours"]]);
  expect(await render("express")).not.toMatch(/Promo café|Soupe|Vitrine|Terrasse|Peut-être/);
  expect((await onAir(ids.four)).map((e) => e.id)).toEqual([otherId]);
  // Xibo revient : chaque écran montre la dernière demandée, sauf si son lancement a été abandonné.
  mock.clearFaults();
  for (let i = 0; i < 4; i++) {
    advance(11 * MIN);
    await worker();
  }
  const seen = await views();
  for (const s of own) {
    const wanted = latest[s] && seen.get(latest[s])!.status === "live" ? [latest[s]] : [];
    expect((await onAir(s)).map((e) => e.id), names[s]).toEqual(wanted);
    expect(await usualContent(s)).toBe(true);
  }
  expect([...seen.values()].filter((v) => ["updating", "uncertain", "stopping", "preparing"].includes(v.status))).toEqual([]);
}, 120_000);

it("gérant limité à un restaurant : une diffusion incertaine d'un autre restaurant ne lui est pas montrée ; partagée, l'écran de l'autre n'est pas nommé", async () => {
  await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db().insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
  const lose = () => mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
  const byAdmin = async (screenIds: string[], mediaId: string) =>
    (await createExpressBroadcast(admin, { clientId: f.ids.A, mediaId, screenIds, endsAt: new Date(Date.now() + 60 * MIN) } as never, { data, now: new Date() })).broadcast.id;
  lose();
  await byAdmin([ids.terrasse], ids.soupe);
  await runNextJob(deps, JOB_HANDLERS);
  mock.clearFaults();
  expect(await expressLines()).toEqual([]);
  const id = await byAdmin([ids.vitrine, ids.terrasse], ids.promo);
  lose();
  while (await runNextJob(deps, JOB_HANDLERS));
  expect((await onAir(ids.vitrine)).map((e) => e.id)).toEqual([id]);
  expect(await expressLines()).toMatchObject([{ name: "Promo café", status: "Mise à jour" }]);
  // (« Soupe » reste dans le choix des visuels, partagés par tout le commerce.)
  expect(await render("express")).not.toMatch(/Terrasse|Montmartre/);
});
