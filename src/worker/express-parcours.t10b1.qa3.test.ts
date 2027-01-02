// QA T10b1, tour 3 : corrections du tour 3 (scheduleExpressCleanups passe
// « en échec » un lancement échoué hors du handler ; message d'arrêt pour une
// annulée), contre le Xibo simulé et le vrai worker (runner + cycle).
// - nouvel essai prévu / tâche en cours sur un autre worker : jamais « en échec » ;
// - cycles simultanés ou répétés : un seul retrait après échec, pas de boucle ;
// - isolation : une tâche d'un client ne touche jamais la diffusion d'un autre ;
// - diffusion déjà lancée dont une synchro échoue hors du handler ;
// - annulée dont l'arrêt échoue sur une erreur interne ; fin passée entre-temps ;
// - parcours : événement créé dont la réponse s'est perdue puis tâche interrompue.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { fr } from "@/i18n/fr";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_ALREADY_OVER_MESSAGE,
  EXPRESS_FORM_IDLE,
  type ExpressActionState,
  type ExpressFormState,
} from "@/app/(client)/diffusion-express/express-state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, expressBroadcastScreens, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { expressOverview, type ExpressView } from "@/server/express/overview";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { EXPRESS_AFTER_FAILURE_KEY, expressLayoutName, scheduleExpressCleanups } from "@/worker/jobs/express";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";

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
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/|\b[1-5]\d\d\b|token|tâche|job|http|error|interrompue/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
/** Décalage de l'horloge du worker (pour passer la fin d'une diffusion). */
let clockShiftMs = 0;
const ids = { vitrine: "", caisse: "", fourB: "", promo: "", promoB: "" };
const ctx = {} as { a: AccessContext; b: AccessContext; adminAsA: AccessContext; adminAsB: AccessContext };
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

async function addXiboMedia(name: string, clientId: string) {
  const s = mock.state;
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
  const [m] = await f.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!.id;
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 20 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-qa3-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 800 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 1000, screenshotPollMs: 20 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(Date.now() + clockShiftMs),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  data = createDataAccess(db);
  ctx.a = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctx.b = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
  ctx.adminAsA = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A };
  ctx.adminAsB = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B };
  const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
  for (const [key, displayId, name, clientId] of [
    ["vitrine", 1, "Vitrine", f.ids.A],
    ["caisse", 3, "Caisse", f.ids.A],
    ["fourB", 2, "Four à pain", f.ids.B],
  ] as const) {
    const [s] = await db.insert(screens).values({ clientId: null, name, xiboDisplayId: displayId }).returning();
    await assignScreen(admin, s!.id, clientId, name, { data, storageDir });
    ids[key] = s!.id;
  }
  await runAll();
  ids.promo = await addXiboMedia("Promo café", f.ids.A);
  ids.promoB = await addXiboMedia("Croissants secrets", f.ids.B);
}, 60_000);

afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  mock.clearFaults();
  clockShiftMs = 0;
  // Rien ne doit rester en attente d'un test à l'autre.
  await runAll();
  await f.handle.db.update(media).set({ deletingAt: null });
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  state.headers = await f.login("a");
});

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState | string> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  try {
    return await actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function cancel(id: string, espaceClientId: string): Promise<ExpressActionState | string> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  try {
    return await actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData({ id, espaceClientId }));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const form = (over: Record<string, string | string[]> = {}) => ({
  espaceClientId: f.ids.A,
  mediaId: ids.promo,
  screenIds: [ids.vitrine],
  fin: "duree",
  dureeMinutes: "30",
  ...over,
});

async function lastOf(clientId: string) {
  const rows = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
  return rows.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)).at(-1)!;
}
const row = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobsOf = (id: string) =>
  f.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`))
    .orderBy(jobs.createdAt);
const layoutsOf = (id: string) => [...mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
const priorityEvents = () => [...mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
async function viewOf(c: AccessContext, id: string, now?: Date): Promise<ExpressView | undefined> {
  const o = await expressOverview(c, { data, ...(now ? { now } : {}) });
  return [...o.current, ...o.upcoming, ...o.recent].find((v) => v.id === id);
}
/** Ce que voient A et l'admin dans l'espace de A ; B et l'admin dans l'espace de B ne voient rien. */
async function shownToA(id: string, now?: Date): Promise<ExpressView> {
  const forA = (await viewOf(ctx.a, id, now))!;
  expect(await viewOf(ctx.adminAsA, id, now)).toEqual(forA);
  expect(await viewOf(ctx.b, id, now)).toBeUndefined();
  expect(await viewOf(ctx.adminAsB, id, now)).toBeUndefined();
  expect(`${forA.statusLabel} ${forA.message ?? ""} ${forA.endLabel}`).not.toMatch(JARGON);
  return forA;
}

/** Fait échouer la tâche active de la diffusion SANS passer par le handler (interrompue trop souvent). */
async function interruptActiveJob(id: string) {
  await f.handle.db
    .update(jobs)
    .set({ attempts: deps.config.jobMaxAttempts })
    .where(and(eq(jobs.type, "sync_express"), sql`${jobs.status} IN ('pending', 'running', 'waiting')`, sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
  await runAll();
}

/** Lancement dont la tâche a été interrompue trop souvent avant d'avoir rien fait. */
async function interruptedLaunch(minutes = "30", over: Record<string, string | string[]> = {}) {
  expect(await launch(form({ dureeMinutes: minutes, ...over }))).toMatchObject({ status: "ok" });
  const b = await lastOf(String(over.espaceClientId ?? f.ids.A));
  await interruptActiveJob(b.id);
  expect((await jobsOf(b.id)).map((j) => j.status)).toEqual(["failed"]);
  expect((await row(b.id)).status).toBe("pending");
  return b;
}

/** Tâche sync_express ajoutée comme le ferait le système (nouvelle synchro d'une diffusion déjà lancée). */
async function addSystemJob(broadcastId: string, clientId: string, over: Partial<typeof jobs.$inferInsert> = {}) {
  const [j] = await f.handle.db
    .insert(jobs)
    .values({ type: "sync_express", clientId, createdByRole: "system", payload: { broadcastId, syncRequests: 0 }, ...over })
    .returning();
  return j!;
}

const afterFailureJobs = async (id: string) => (await jobsOf(id)).filter((j) => j.payload[EXPRESS_AFTER_FAILURE_KEY] === true);

describe("QA T10b1 tour 3 — nouvel essai prévu ou tâche en cours : jamais « en échec »", () => {
  it("lancement en panne avec nouvel essai prévu (tâche « à faire » datée) : reste « Mise à jour » sur plusieurs cycles, puis se lance", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    // Premier essai en panne, nouvel essai prévu dans 1 min.
    const slow: WorkerDeps = { ...deps, config: { ...deps.config, jobRetryBaseMs: 60_000 } };
    expect(await runNextJob(slow, JOB_HANDLERS)).toBe(true);
    const [retry] = await jobsOf(b.id);
    expect(retry).toMatchObject({ status: "pending", attempts: 1 });
    expect(retry!.runAfter!.getTime()).toBeGreaterThan(Date.now() + 30_000);
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect((await row(b.id)).status).toBe("pending");
    // T74 : panne pendant la création, on ne sait pas si elle a eu lieu (avant : « En préparation »).
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Mise à jour", message: fr["express.unconfirmed"], canCancel: true });

    mock.clearFaults();
    clockShiftMs = 61_000;
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "active" });
    expect(await shownToA(b.id, new Date(Date.now() + clockShiftMs))).toMatchObject({ statusLabel: "En cours", canCancel: true });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
  });

  it("tâche en cours sur un autre worker (bail valide) + une tâche plus récente en échec : la diffusion n'est pas touchée", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    // Un autre worker prend la tâche (bail de 10 min) et ne l'a pas finie.
    const [launchJob] = await jobsOf(b.id);
    await f.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(Date.now() + deps.config.jobLeaseMs), startedAt: new Date() })
      .where(eq(jobs.id, launchJob!.id));
    // Tâche plus récente en échec (ex. refusée) : la « dernière » tâche est en échec, mais une autre tourne.
    await addSystemJob(b.id, f.ids.A, { status: "failed", error: "x", createdAt: new Date(Date.now() + 1000) });
    for (let i = 0; i < 2; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect((await row(b.id)).status).toBe("pending");
    expect(await afterFailureJobs(b.id)).toHaveLength(0);

    // Le bail expire : la tâche est reprise et la diffusion se lance normalement.
    clockShiftMs = deps.config.jobLeaseMs + 1000;
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect((await row(b.id)).status).toBe("cancelled");
  });
});

describe("QA T10b1 tour 3 — cycles du worker répétés ou simultanés", () => {
  it("trois cycles en parallèle puis trois successifs : une seule tâche de retrait après échec, pas de boucle", async () => {
    const b = await interruptedLaunch();
    const counts = await Promise.all([scheduleExpressCleanups(deps), scheduleExpressCleanups(deps), scheduleExpressCleanups(deps)]);
    expect(counts.reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1);
    expect(await afterFailureJobs(b.id)).toHaveLength(1);
    expect((await row(b.id)).status).toBe("failed");
    await runAll();
    for (let i = 0; i < 3; i++) {
      await scheduleExpressCleanups(deps);
      await runAll();
    }
    expect((await jobsOf(b.id)).map((j) => [j.status, j.payload[EXPRESS_AFTER_FAILURE_KEY] === true])).toEqual([
      ["failed", false],
      ["succeeded", true],
    ]);
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: false });
  });

  it("le retrait après échec est lui aussi interrompu trop souvent : reste « en échec », jamais recréé", async () => {
    const b = await interruptedLaunch();
    await scheduleExpressCleanups(deps);
    await interruptActiveJob(b.id);
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect((await jobsOf(b.id)).map((j) => j.status)).toEqual(["failed", "failed"]);
    expect(await row(b.id)).toMatchObject({ status: "failed" });
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: false });
  });

  it("fin déjà passée au premier cycle : un retrait après échec (pas une fin naturelle), statut « en échec », jamais « Terminée »", async () => {
    const b = await interruptedLaunch("5");
    clockShiftMs = 6 * 60_000;
    const later = new Date(Date.now() + clockShiftMs);
    expect(await scheduleExpressCleanups(deps)).toBe(1);
    const created = (await jobsOf(b.id)).at(-1)!;
    expect(created.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
    await runAll();
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await row(b.id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(await shownToA(b.id, later)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: false });
  });
});

describe("QA T10b1 tour 3 — isolation entre clients dans le cycle du worker", () => {
  it("une tâche en échec de A qui vise la diffusion de B (payload non fiable) ne passe pas B « en échec »", async () => {
    // Diffusion de B préparée par l'admin global, sans tâche (cas de dépannage).
    const now = new Date();
    const [bb] = await f.handle.db
      .insert(expressBroadcasts)
      .values({ clientId: f.ids.B, mediaId: ids.promoB, startsAt: now, endsAt: new Date(now.getTime() + 30 * 60_000) })
      .returning();
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: bb!.id, screenId: ids.fourB });
    await addSystemJob(bb!.id, f.ids.A, { status: "failed", error: "x" });
    // A a en même temps un vrai lancement interrompu : seul celui-là change.
    const a = await interruptedLaunch();
    await scheduleExpressCleanups(deps);
    expect((await row(bb!.id)).status).toBe("pending");
    expect((await row(a.id)).status).toBe("failed");
    const forB = await f.handle.db.select().from(jobs).where(sql`${jobs.payload} ->> 'broadcastId' = ${bb!.id}`);
    expect(forB.every((j) => j.clientId === f.ids.A && j.status === "failed")).toBe(true);
    await runAll();
    // La diffusion de B n'apparaît jamais chez A.
    expect(await viewOf(ctx.a, bb!.id)).toBeUndefined();
    expect(await viewOf(ctx.adminAsA, bb!.id)).toBeUndefined();
    expect((await viewOf(ctx.b, bb!.id))?.statusLabel).toBe("En préparation");
    // Ménage : B l'arrête.
    await f.handle.db.delete(expressBroadcasts).where(eq(expressBroadcasts.id, bb!.id));
  });

  it("lancements interrompus chez A et chez B : chacun passe « en échec », chaque retrait porte le bon client", async () => {
    const a = await interruptedLaunch();
    state.headers = await f.login("b");
    const b = await interruptedLaunch("30", { espaceClientId: f.ids.B, mediaId: ids.promoB, screenIds: [ids.fourB] });
    state.headers = await f.login("a");
    await scheduleExpressCleanups(deps);
    const [ja] = await afterFailureJobs(a.id);
    const [jb] = await afterFailureJobs(b.id);
    expect(ja!.clientId).toBe(f.ids.A);
    expect(jb!.clientId).toBe(f.ids.B);
    await runAll();
    expect(await row(a.id)).toMatchObject({ status: "failed" });
    expect(await row(b.id)).toMatchObject({ status: "failed" });
    expect((await viewOf(ctx.b, b.id))?.statusLabel).toBe("N'a pas pu être lancée");
    expect(await viewOf(ctx.a, b.id)).toBeUndefined();
  });
});

describe("QA T10b1 tour 3 — diffusion déjà lancée dont une synchro échoue hors du handler", () => {
  async function liveWithInterruptedResync(minutes = "30") {
    expect(await launch(form({ dureeMinutes: minutes }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    await addSystemJob(b.id, f.ids.A, { attempts: deps.config.jobMaxAttempts });
    await runAll();
    expect((await jobsOf(b.id)).at(-1)!.status).toBe("failed");
    return live;
  }

  it("reste « En cours » (jamais « N'a pas pu être lancée »), arrêt possible et efficace", async () => {
    const live = await liveWithInterruptedResync();
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await row(live.id)).toMatchObject({ status: "active", xiboEventId: live.xiboEventId });
    expect(await shownToA(live.id)).toMatchObject({ statusLabel: "En cours", message: null, canCancel: true });
    expect(await cancel(live.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(live.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(priorityEvents().filter((e) => e.eventId === live.xiboEventId)).toHaveLength(0);
    expect(await shownToA(live.id)).toMatchObject({ statusLabel: "Annulée" });
  });

  it("fin passée : une fin naturelle (pas un retrait après échec), « Terminée », retirée de Xibo, pas de boucle", async () => {
    const live = await liveWithInterruptedResync("5");
    clockShiftMs = 6 * 60_000;
    expect(await scheduleExpressCleanups(deps)).toBe(1);
    expect(await afterFailureJobs(live.id)).toHaveLength(0);
    await runAll();
    for (let i = 0; i < 3; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await row(live.id)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(priorityEvents().filter((e) => e.eventId === live.xiboEventId)).toHaveLength(0);
    expect(layoutsOf(live.id)).toHaveLength(0);
    expect(await shownToA(live.id, new Date(Date.now() + clockShiftMs))).toMatchObject({ statusLabel: "Terminée", message: null });
  });
});

describe("QA T10b1 tour 3 — annulée dont l'arrêt échoue hors du handler", () => {
  it("arrêt en erreur interne (pas Xibo) : « Arrêt en cours » + message d'ARRÊT, arrêt relançable, puis retrait après échec → « Annulée »", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await f.handle.db
      .update(jobs)
      .set({ attempts: deps.config.jobMaxAttempts - 1 })
      .where(and(eq(jobs.status, "pending"), sql`${jobs.payload} ->> 'broadcastId' = ${b.id}`));
    const broken = new Proxy(deps.xibo, {
      get(target, prop, receiver) {
        if (prop === "deleteScheduleEvent") return async () => {
          throw new TypeError("panne interne inattendue");
        };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    for (let i = 0; i < 5; i++) if (!(await runNextJob({ ...deps, xibo: broken }, JOB_HANDLERS))) break;
    expect((await jobsOf(b.id)).at(-1)!.status).toBe("failed");
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: live.xiboEventId });
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed, canCancel: true });

    // Le cycle du worker ne la passe pas « en échec » (elle est annulée) et crée UN retrait après échec.
    clockShiftMs = 40 * 60_000; // fin passée entre-temps
    await scheduleExpressCleanups(deps);
    expect((await row(b.id)).status).toBe("cancelled");
    expect(await afterFailureJobs(b.id)).toHaveLength(1);
    await runAll();
    for (let i = 0; i < 2; i++) expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(priorityEvents().filter((e) => e.eventId === live.xiboEventId)).toHaveLength(0);
    expect(await shownToA(b.id, new Date(Date.now() + clockShiftMs))).toMatchObject({ statusLabel: "Annulée", message: null, canCancel: false });
  });
});

describe("QA T10b1 tour 3 — parcours complet : événement créé dont la réponse s'est perdue, puis tâche interrompue", () => {
  it("rien ne reste à l'écran : « N'a pas pu être lancée », retrait après échec, Xibo propre", async () => {
    const before = priorityEvents().length;
    // Xibo crée l'événement mais la réponse se perd ; le nouvel essai n'a jamais lieu (worker redémarré trop souvent).
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    expect(await launch(form({ screenIds: [ids.vitrine, ids.caisse] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
    mock.clearFaults();
    expect(priorityEvents().length).toBe(before + 1); // orphelin dans Xibo
    expect(layoutsOf(b.id)).toHaveLength(1);
    await interruptActiveJob(b.id);
    expect(await row(b.id)).toMatchObject({ status: "pending", xiboEventId: null });
    // T74 : elle est encore à l'écran (orphelin ci-dessus) ; avant, la page disait « N'a pas pu être lancée ».
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Peut-être en cours", message: fr["express.uncertain"], canCancel: true });

    await scheduleExpressCleanups(deps);
    expect((await row(b.id)).status).toBe("failed");
    // Une fois « en échec », l'arrêt n'est plus proposé ni accepté (le retrait est automatique).
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Peut-être en cours", canCancel: false });
    expect(await cancel(b.id, f.ids.A)).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
    await runAll();
    expect(priorityEvents()).toHaveLength(before);
    expect(layoutsOf(b.id)).toHaveLength(0);
    expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: false });
    // B ne voit ni n'arrête la diffusion de A.
    state.headers = await f.login("b");
    expect(await cancel(b.id, f.ids.B)).toMatchObject({ status: "error" });
  });
});
