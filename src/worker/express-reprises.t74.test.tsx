// T74 : diffusion express. (1) Quand une diffusion en remplace une autre, le
// retrait de l'ancienne passe toujours d'abord, quels que soient les identifiants
// des tâches. (2) Après une réponse perdue, la page « Diffusion express » dit la
// même chose que l'accueil. Vrai worker contre le Xibo simulé, pages rendues.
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
import { createCampaign } from "@/server/campaigns/service";
import { setClientActive } from "@/server/admin/management";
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

/** Force les identifiants des tâches en attente : `first` aura le plus petit. */
async function forceIds(first: string) {
  for (const j of await pending()) {
    const id = `${j.payload.broadcastId === first ? "0" : "f"}0000000-0000-4000-8000-000000000000`;
    await db().update(jobs).set({ id }).where(eq(jobs.id, j.id));
  }
}

describe("une diffusion express en remplace une autre", () => {
  it.each(["l'ancienne", "la nouvelle"])("identifiant le plus petit à la tâche de %s : le retrait d'abord, jamais les deux à l'écran", async (which) => {
    const a = await launch([ids.vitrine]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine], 60, ids.soupe);
    const queued = await pending();
    expect(queued.map((j) => j.payload.broadcastId).sort()).toEqual([a, b].sort());
    await forceIds(which === "l'ancienne" ? a : b);
    const seen: string[][] = [];
    while (await runNextJob(deps, JOB_HANDLERS)) {
      seen.push((await onAir(ids.vitrine)).map((r) => r.id));
      expect(await usualContent(ids.vitrine)).toBe(true);
    }
    expect(seen).toEqual([[], [b]]);
  });

  it("remplacée sur un seul de ses deux écrans : elle est d'abord retirée de cet écran, et garde l'autre", async () => {
    const a = await launch([ids.vitrine, ids.terrasse]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine], 60, ids.soupe);
    await forceIds(b);
    await runNextJob(deps, JOB_HANDLERS);
    expect(await onAir(ids.vitrine)).toEqual([]);
    expect((await onAir(ids.terrasse)).map((r) => r.id)).toEqual([a]);
    await worker();
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([b]);
    expect((await onAir(ids.terrasse)).map((r) => r.id)).toEqual([a]);
  });

  it("le retrait échoue : la nouvelle passe quand même, sans l'attendre", async () => {
    const a = await launch([ids.vitrine]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine], 60, ids.soupe);
    await forceIds(b);
    mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 1 });
    await worker();
    expect((await onAir(ids.vitrine)).map((r) => r.id).sort()).toEqual([a, b].sort());
    await workerToTheEnd();
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([b]);
  });

  it("T75b, le retrait échoue pour de bon : l'accueil annonce la nouvelle et dit que l'ancienne est peut-être encore là ; rien chez l'autre client", async () => {
    const a = await launch([ids.vitrine, ids.terrasse]);
    await worker();
    advance(MIN);
    const b = await launch([ids.vitrine, ids.terrasse], 60, ids.soupe);
    mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 100_000 });
    await workerToTheEnd();
    expect((await onAir(ids.vitrine)).map((r) => r.id).sort()).toEqual([a, b].sort());
    const both =
      "Au programme en ce moment : Diffusion express : Soupe · Peut-être en ce moment : Diffusion express : Promo café (mise à jour de l'écran pas encore confirmée)";
    expect(await cards()).toEqual({ Vitrine: both, Terrasse: both });
    await db().update(users).set({ locale: "en" });
    expect((await cards()).Vitrine).toMatch(/^Scheduled right now: .*Soupe · Maybe on right now: .*Promo café \(screen update not confirmed yet\)$/);
    await db().update(users).set({ locale: "fr" });
    await as("b");
    expect(await render("ecrans")).not.toMatch(/Promo café|Soupe|Peut-être/);
    await as("a");

    // Le retrait finit par réussir : plus de doute.
    mock.clearFaults();
    for (let i = 0; i < 4 && (await onAir(ids.vitrine)).length > 1; i++) {
      advance(11 * MIN);
      await worker();
    }
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([b]);
    expect((await cards()).Vitrine).toBe("Au programme en ce moment : Diffusion express : Soupe");
  });

  it("client désactivé : écrans, puis campagnes, puis diffusions, quels que soient les identifiants ; rien chez l'autre client", async () => {
    await createCampaign(
      ctxA,
      { name: "Matinée", mediaIds: [ids.promo], screenIds: [ids.vitrine], frequency: "daily", weekdays: [], allDay: false, startTime: "09:00", endTime: "12:00", startDate: "2026-11-26", endDate: null, mode: "replace" },
      { data, now: new Date() },
    );
    await launch([ids.vitrine]);
    await launch([ids.terrasse]);
    await worker();
    const before = new Set((await db().select().from(jobs)).map((j) => j.id));
    await setClientActive(admin, f.ids.A, false, { data, now: new Date() });
    // Identifiants dans l'ordre inverse de la création.
    const order = (await db().select().from(jobs).orderBy(jobs.createdAt)).filter((j) => !before.has(j.id));
    for (const [i, j] of order.entries()) {
      await db().update(jobs).set({ id: `00000000-0000-4000-8000-00000000000${9 - i}` }).where(eq(jobs.id, j.id));
    }
    expect(order.every((j) => j.clientId === f.ids.A)).toBe(true);
    const claimed: string[] = [];
    for (let j = await claimNextJob(deps); j; j = await claimNextJob(deps)) claimed.push(j.type);
    expect(claimed).toEqual(["prepare_screen", "prepare_screen", "sync_campaign", "sync_express", "sync_express"]);
  });
});

describe("page « Diffusion express » après une réponse perdue : la même règle que l'accueil", () => {
  const CARD = "Peut-être en ce moment : Diffusion express : Promo café (mise à jour de l'écran pas encore confirmée)";
  const lost = () => mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });

  it("« Mise à jour », puis « Peut-être en cours » jusqu'à sa fin ; rien chez l'autre client ; échec quand le retrait est sûr", async () => {
    lost();
    const id = await launch([ids.vitrine], 120);
    expect(await expressLines()).toMatchObject([{ status: "En préparation", message: null }]);
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([id]); // elle passe vraiment
    expect((await cards()).Vitrine).toBe(CARD);
    expect(await expressLines()).toEqual([
      { name: "Promo café", status: "Mise à jour", message: "Lancement pas encore confirmé : cette diffusion passe peut-être déjà sur vos écrans.", now: true },
    ]);

    await workerToTheEnd();
    expect((await db().select().from(expressBroadcasts))[0]).toMatchObject({ status: "failed", xiboEventId: null });
    expect((await onAir(ids.vitrine)).map((r) => r.id)).toEqual([id]);
    expect((await cards()).Vitrine).toBe(CARD);
    const message = "Le lancement n'a pas pu être confirmé : cette diffusion passe peut-être sur vos écrans, au plus tard jusqu'à sa fin.";
    expect(await expressLines()).toEqual([{ name: "Promo café", status: "Peut-être en cours", message, now: true }]);

    await db().update(users).set({ locale: "en" });
    await as("a");
    expect(await expressLines()).toMatchObject([{ status: "May be playing", message: expect.stringMatching(/^The launch couldn't be confirmed/) as string }]);
    await db().update(users).set({ locale: "fr" });

    // Isolation : l'autre client ne voit ni la diffusion, ni le doute.
    await as("b");
    expect(await expressLines()).toEqual([]);
    expect(await render("express")).not.toMatch(/Promo café|Vitrine|Peut-être en cours/);
    await as("a");

    // Xibo revient : le retrait réussit, il n'y a plus de doute.
    mock.clearFaults();
    for (let i = 0; i < 4 && (await onAir(ids.vitrine)).length > 0; i++) {
      advance(16 * MIN);
      await worker();
    }
    expect(await onAir(ids.vitrine)).toEqual([]);
    expect((await cards()).Vitrine).toBe(NOTHING);
    expect(await expressLines()).toMatchObject([{ status: "N'a pas pu être lancée", now: false }]);
  });

  it("fin passée : plus de doute, comme sur l'accueil", async () => {
    lost();
    await launch([ids.vitrine], 30);
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    await workerToTheEnd();
    expect(await expressLines()).toMatchObject([{ status: "Peut-être en cours" }]);
    advance(31 * MIN);
    expect((await cards()).Vitrine).toBe(NOTHING);
    expect(await expressLines()).toMatchObject([{ status: "N'a pas pu être lancée", now: false }]);
  });

  it("refus clair de Xibo : rien n'a été créé, « N'a pas pu être lancée »", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 100 });
    await launch([ids.vitrine]);
    await workerToTheEnd();
    expect(await onAir(ids.vitrine)).toEqual([]);
    expect(await expressLines()).toMatchObject([{ status: "N'a pas pu être lancée", now: false }]);
  });
});
