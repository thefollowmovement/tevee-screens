// T53 : écran passé en diffusion express, puis retiré ou donné à un autre
// client par les actions de l'équipe Tevee, de bout en bout : action → garde →
// session better-auth → base PGlite, puis worker contre le Xibo simulé. Plus
// rien de l'ancien client ne doit rester sur l'écran. Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés. Horloge : la vraie, décalée
// pour passer la fin d'une diffusion (règle T38).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { adminFr } from "@/i18n/admin/fr";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, expressBroadcasts, expressBroadcastScreens, jobs, media, screens, sessions, users } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { setClientActive } from "@/server/admin/management";
import { createXiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { EXPRESS_RETRY_DELAY_MS, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const HOUR = 3_600_000;
const IN_EXPRESS = adminFr["admin.error.screenInExpress"];
const idle = { status: "idle" } as const;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
let offset = 0;
let promo = "";
/** Vitrine (part) et Caisse (reste) chez A. */
const ids = { vitrine: "", caisse: "" };
let ctxA: AccessContext;
let ctxB: AccessContext;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now() + offset);
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t53-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  data = createDataAccess(f.handle.db);
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0 },
    logger: silent,
    now: () => new Date(Date.now() + offset),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  ctxA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctxB = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  await rm(storageDir, { recursive: true, force: true });
});

const db = () => f.handle.db;
const now = () => new Date(Date.now() + offset);
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const links = async (id: string) =>
  (await db().select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, id))).map((l) => l.screenId);

/** Ce que fait la boucle du worker : retraits à prévoir, puis toutes les tâches. */
async function worker() {
  for (let round = 0; round < 10; round++) {
    const created = await scheduleExpressCleanups(deps);
    let ran = 0;
    while (await runNextJob(deps, JOB_HANDLERS)) if (++ran > 60) throw new Error("boucle ?");
    if (created === 0 && ran === 0) return;
  }
  throw new Error("boucle ?");
}

async function adminActions() {
  state.headers = await f.login("admin");
  return import("@/app/admin/gestion-actions");
}
async function screenForm(screenId: string, extra: Record<string, string> = {}): Promise<FormData> {
  const current = await screenRow(screenId);
  const [latest] = await db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(sql`${jobs.createdAt} DESC`)
    .limit(1);
  const fd = new FormData();
  const values = { screenId, attenduClientId: current.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra };
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
async function attempt(run: () => Promise<unknown>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const remove = async (screenId: string) => {
  const a = await adminActions();
  const fd = await screenForm(screenId);
  return attempt(() => a.retirerEcran(idle, fd));
};
const assign = async (screenId: string, clientId: string, nom: string) => {
  const a = await adminActions();
  const fd = await screenForm(screenId, { clientId, nom });
  return attempt(() => a.attribuerEcran(idle, fd));
};
const refusal = (message: string) => ({ status: "error", message });

async function page(who: "a" | "b") {
  state.headers = await f.login(who);
  const mod = await import("@/app/(client)/diffusion-express/page");
  const element = await (mod.default as (p: unknown) => Promise<ReactElement>)({ params: Promise.resolve({}), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element).replace(/&#x27;/g, "'");
}

const eventsOn = async (screenId: string) => {
  const group = (await screenRow(screenId)).xiboDisplayGroupId!;
  return [...mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
};
const expressEventsOn = async (screenId: string) => (await eventsOn(screenId)).filter((e) => Number(e.isPriority) > 0);
/** Rien de la diffusion `id` ne reste dans le Xibo simulé (événement, mise en page, liste). */
function expectNothingOf(id: string) {
  const name = expressLayoutName(id);
  expect([...mock.state.layouts.values()].filter((l) => l.layout.startsWith(name))).toEqual([]);
  expect([...mock.state.playlists.values()].filter((p) => p.name.startsWith(name))).toEqual([]);
}
const xiboDown = () => mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

const launch = async (screenIds: string[]) =>
  (await createExpressBroadcast(ctxA, { mediaId: promo, screenIds, endsAt: new Date(now().getTime() + HOUR) }, { data, now: now() })).broadcast.id;

beforeEach(async () => {
  offset = 0;
  await db().delete(expressBroadcasts);
  await db().delete(jobs);
  await db().delete(alerts);
  await db().delete(screens);
  await db().delete(media);
  await db().delete(sessions);
  await db().delete(auditLog);
  await db().update(users).set({ locale: "fr" });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: "tevee-media-promo",
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "promo.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  promo = (
    await db().insert(media).values({ clientId: f.ids.A, name: "Promo café", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning()
  )[0]!.id;
  for (const [key, n, name] of [["vitrine", 1, "Vitrine"], ["caisse", 3, "Caisse"]] as const) {
    const [created] = await db().insert(screens).values({ name: `Écran ${n}`, xiboDisplayId: n, online: true, mediaStatus: "up_to_date", lastSeenAt: new Date() }).returning();
    ids[key] = created!.id;
    expect(await assign(created!.id, f.ids.A, name)).toBe(`→ /admin/ecrans/${created!.id}?demande=attribution`);
  }
  await worker();
});
afterEach(() => {
  mock.clearFaults();
});

describe("T53 : retirer un écran après une diffusion express", () => {
  it("diffusion lancée puis arrêtée : refusé tant que l'arrêt n'est pas fait, puis retiré, puis donné à B ; plus rien de A sur l'écran", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toEqual(refusal(IN_EXPRESS));

    await cancelExpressBroadcast(ctxA, id, { data, now: now() });
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);

    expect(await remove(ids.vitrine)).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=retrait`);
    expect((await screenRow(ids.vitrine)).clientId).toBeNull();
    expect(await links(id)).toEqual([ids.caisse]);
    await worker();
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=attribution`);
    await worker();
    const onScreen = await eventsOn(ids.vitrine);
    expect(onScreen).toHaveLength(1);
    expect(Number(onScreen[0]!.isPriority)).toBe(0);
    expect(onScreen[0]!.campaignId).toBe((await screenRow(ids.vitrine)).xiboCampaignId);
    expectNothingOf(id);
    expect(await db().select().from(alerts)).toEqual([]);

    const htmlA = await page("a");
    expect(htmlA).toContain("Promo café");
    expect(htmlA).toContain("Caisse");
    expect(htmlA).not.toMatch(/Vitrine|Four/);
    const htmlB = await page("b");
    expect(htmlB).toContain("Four");
    expect(htmlB).not.toMatch(/Promo café|Vitrine|Caisse/);
    // B peut utiliser l'écran : sa propre diffusion n'a rien à remplacer.
    expect(await data.expressBroadcasts.replacementsFor(ctxB, [ids.vitrine], now())).toEqual([]);
  });

  it("fin naturelle : refusé avant le passage du worker, accepté après ; historique de A lisible sans écran, en français et en anglais", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    offset = 2 * HOUR;
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    await worker();
    expect((await row(id)).status).toBe("ended");
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=attribution`);
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    expectNothingOf(id);

    expect(await page("a")).toContain("Écran retiré depuis");
    await db().update(users).set({ locale: "en" });
    const english = await page("a");
    expect(english).toContain("Screen removed since then");
    expect(english).not.toContain("Écran retiré");
  });

  it("panne de Xibo à la fin (deux écrans) : refusé pendant la panne, le worker refait le retrait tout seul au retour, puis l'écran part", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    offset = 2 * HOUR;
    xiboDown();
    await worker();
    expect(await row(id)).toMatchObject({ status: "active" });
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    // Toujours en panne 10 minutes plus tard : l'essai suivant échoue aussi.
    offset += EXPRESS_RETRY_DELAY_MS + 1_000;
    await worker();
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toEqual(refusal(IN_EXPRESS));
    mock.clearFaults();
    await worker();
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    offset += EXPRESS_RETRY_DELAY_MS + 1_000;
    await worker();
    expect(await row(id)).toMatchObject({ status: "ended", xiboEventId: null });
    expectNothingOf(id);
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=attribution`);
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    expect(await links(id)).toEqual([ids.caisse]);
    const [last] = await db().select().from(jobs).where(eq(jobs.type, "prepare_screen")).orderBy(sql`${jobs.createdAt} DESC`).limit(1);
    expect(last).toMatchObject({ clientId: f.ids.B, status: "succeeded" });
    expect((await db().select().from(alerts)).filter((x) => !x.resolved)).toEqual([]);
  });

  it("lancement « en échec » dont l'événement existe dans Xibo : l'écran reste à A tant que la diffusion peut passer, puis part", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    await worker();
    mock.clearFaults();
    expect(await row(id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toEqual(refusal(IN_EXPRESS));
    offset = EXPRESS_RETRY_DELAY_MS + 1_000;
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    expect((await row(id)).status).toBe("failed");
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=attribution`);
    await worker();
    expectNothingOf(id);
  });

  it("arrêt impossible (panne) : refusé, « Réessayer l'arrêt » débloque sans attendre", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    await cancelExpressBroadcast(ctxA, id, { data, now: now() });
    xiboDown();
    await worker();
    mock.clearFaults();
    await worker();
    expect(await row(id)).toMatchObject({ status: "cancelled" });
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    expect(await page("a")).toContain("Réessayer l'arrêt");
    await cancelExpressBroadcast(ctxA, id, { data, now: now() });
    await worker();
    expect(await remove(ids.vitrine)).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=retrait`);
    await worker();
    expectNothingOf(id);
  });

  it("client désactivé pendant une panne : l'écran se débloque tout seul au retour de Xibo, sans « Relancer l'arrêt »", async () => {
    const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    await setClientActive(admin, f.ids.A, false, { data, now: now() });
    try {
      xiboDown();
      await worker();
      mock.clearFaults();
      expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
      offset = EXPRESS_RETRY_DELAY_MS + 1_000;
      await worker();
      expect(await row(id)).toMatchObject({ status: "cancelled", xiboEventId: null });
      expect(await remove(ids.vitrine)).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=retrait`);
      await worker();
      expect(await expressEventsOn(ids.vitrine)).toEqual([]);
      expectNothingOf(id);
    } finally {
      await setClientActive(admin, f.ids.A, true, { data, now: now() });
    }
  });

  it("le commerçant et B, connectés, ne peuvent pas retirer l'écran par l'action de l'équipe Tevee", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    await cancelExpressBroadcast(ctxA, id, { data, now: now() });
    await worker();
    const a = await import("@/app/admin/gestion-actions");
    const fd = await screenForm(ids.vitrine);
    for (const who of ["a", "b"] as const) {
      state.headers = await f.login(who);
      const result = await attempt(() => a.retirerEcran(idle, fd)).catch((e: unknown) => String(e));
      expect(String(result)).not.toContain("demande=retrait");
      expect((await screenRow(ids.vitrine)).clientId).toBe(f.ids.A);
    }
    expect(await links(id)).toEqual([ids.vitrine]);
  });
});
