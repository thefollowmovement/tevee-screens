// QA T10b1, tour 2 : message et statut affichés après les échecs, contre le
// Xibo simulé et le vrai worker (runner + scheduleExpressCleanups).
// - lancement refusé (visuel plus disponible) puis retrait après échec
//   (`afterFailure`) réussi OU en échec : le message du lancement reste ;
// - annulée dont le retrait échoue, puis retrait après échec réussi / en échec ;
// - tâche interrompue trop souvent (échec sans passer par le handler) : la
//   diffusion reste « en attente » ; affichage avant et après la fin.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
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
import { auditLog, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-qa2-"));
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

describe("QA T10b1 tour 2 — lancement refusé puis retrait après échec (worker réel)", () => {
  it("visuel retiré avant le passage du worker : « visuel plus disponible » reste affiché après un retrait après échec RÉUSSI", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    // Le visuel part en suppression avant que le worker ne passe.
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.promo));
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "failed", xiboEventId: null });
    const first = await shownToA(b.id);
    expect(first).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.mediaNotReady, canCancel: false });

    // Cycle suivant : une tâche de retrait après échec, une seule fois.
    expect(await scheduleExpressCleanups(deps)).toBeGreaterThanOrEqual(1);
    await runAll();
    expect(await scheduleExpressCleanups(deps)).toBe(0);
    const all = await jobsOf(b.id);
    expect(all.map((j) => [j.status, j.payload[EXPRESS_AFTER_FAILURE_KEY] === true])).toEqual([
      ["failed", false],
      ["succeeded", true],
    ]);
    expect(await shownToA(b.id)).toEqual(first);
    // Toujours pas d'arrêt possible ni d'arrêt accepté.
    expect(await cancel(b.id, f.ids.A)).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
  });

  it("… et après un retrait après échec EN ÉCHEC (Xibo en panne à chaque essai) : même statut, même message", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.promo));
    await runAll();
    const first = await shownToA(b.id);
    expect(first).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.mediaNotReady });

    // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
    mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 500 });
    await scheduleExpressCleanups(deps);
    await runAll();
    const all = await jobsOf(b.id);
    const after = all.at(-1)!;
    expect(after.payload[EXPRESS_AFTER_FAILURE_KEY]).toBe(true);
    expect(after.status).toBe("failed");
    expect(after.attempts).toBe(deps.config.jobMaxAttempts);
    // Le retrait après échec n'est pas recréé en boucle.
    expect(await scheduleExpressCleanups(deps)).toBe(0);
    mock.clearFaults();
    expect(await shownToA(b.id)).toEqual(first);
  });

  it("lancement en panne (500 à chaque essai, plusieurs tentatives) puis retrait après échec réussi : message générique, rien ne reste dans Xibo", async () => {
    const before = priorityEvents().length;
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    expect(await launch(form({ screenIds: [ids.caisse] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    mock.clearFaults();
    const [launchJob] = await jobsOf(b.id);
    expect(launchJob).toMatchObject({ status: "failed", attempts: deps.config.jobMaxAttempts });
    // T74 : panne à la création, on ne sait pas si elle a eu lieu ; certain seulement après le retrait.
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Peut-être en cours", canCancel: false });
    expect(layoutsOf(b.id)).toHaveLength(1); // publié avant la panne
    await scheduleExpressCleanups(deps);
    await runAll();
    expect(layoutsOf(b.id)).toHaveLength(0);
    expect(priorityEvents()).toHaveLength(before);
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: false });
  });
});

describe("QA T10b1 tour 2 — annulée dont le retrait échoue", () => {
  it("en cours, arrêt en panne, retrait après échec en panne lui aussi : « Arrêt en cours » + message clair, nouvel essai possible, puis « Annulée »", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");

    mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500 });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    const stuck = await shownToA(b.id);
    expect(stuck).toMatchObject({ statusLabel: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed, canCancel: true });

    // Cycle suivant (panne toujours là) : retrait après échec, en échec lui aussi.
    await scheduleExpressCleanups(deps);
    await runAll();
    expect((await jobsOf(b.id)).some((j) => j.payload[EXPRESS_AFTER_FAILURE_KEY] === true && j.status === "failed")).toBe(true);
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed, canCancel: true });

    // B ne peut pas relancer l'arrêt de A, même pendant la panne.
    state.headers = await f.login("b");
    expect(await cancel(b.id, f.ids.B)).toMatchObject({ status: "error" });
    state.headers = await f.login("a");

    mock.clearFaults();
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Annulée", message: null, canCancel: false });
    expect(priorityEvents().filter((e) => e.eventId === live.xiboEventId)).toHaveLength(0);
  });

  // BUG (tour 2) : quand la tâche d'ARRÊT échoue sans passer par le handler
  // (« interrompue trop souvent ») ou sur une erreur interne, son message
  // n'est pas un message lisible ; `expressSyncFailureMessage` le remplace par
  // le message générique… de LANCEMENT. La page affiche alors « Arrêt en
  // cours » avec « La diffusion express n'a pas pu être lancée sur vos
  // écrans », alors qu'elle a été lancée (elle est peut-être encore à
  // l'écran). Attendu : le message d'arrêt impossible (`cancelFailed`).
  it("en cours, tâche d'arrêt interrompue trop souvent : « Arrêt en cours » avec le message d'ARRÊT impossible, pas « n'a pas pu être lancée »", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await f.handle.db
      .update(jobs)
      .set({ attempts: deps.config.jobMaxAttempts })
      .where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "pending"), sql`${jobs.payload} ->> 'broadcastId' = ${b.id}`));
    await runAll();
    try {
      expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed, canCancel: true });
    } finally {
      // Ménage : l'arrêt est relancé pour ne rien laisser dans le Xibo simulé.
      await cancel(b.id, f.ids.A);
      await runAll();
    }
  });

  it("arrêtée avant le passage du worker, retrait en panne puis retrait après échec réussi : « Arrêt en cours » puis « Annulée »", async () => {
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
    mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 500 });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Arrêt en cours", message: EXPRESS_MESSAGES.cancelFailed });
    mock.clearFaults();
    await scheduleExpressCleanups(deps);
    await runAll();
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Annulée", message: null, canCancel: false });
    expect(await scheduleExpressCleanups(deps)).toBe(0);
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Annulée" });
  });
});

describe("QA T10b1 tour 2 — tâche de lancement interrompue trop souvent (diffusion restée « en attente »)", () => {
  /** Lancement dont la tâche a été interrompue (redémarrages du worker) jusqu'au nombre maximal d'essais. */
  async function interruptedLaunch(minutes: string) {
    expect(await launch(form({ dureeMinutes: minutes }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await f.handle.db
      .update(jobs)
      .set({ attempts: deps.config.jobMaxAttempts })
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${b.id}`));
    await runAll();
    expect((await jobsOf(b.id)).map((j) => j.status)).toEqual(["failed"]);
    expect((await row(b.id)).status).toBe("pending");
    return b;
  }

  it("avant la fin : « N'a pas pu être lancée », message générique sans jargon, arrêt encore possible (et accepté)", async () => {
    const b = await interruptedLaunch("30");
    const view = await shownToA(b.id);
    expect(view).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed, canCancel: true });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await shownToA(b.id)).toMatchObject({ statusLabel: "Annulée", canCancel: false });
  });

  it("fin pile maintenant (avant le passage du worker) : « N'a pas pu être lancée », jamais « Terminée »", async () => {
    const b = await interruptedLaunch("5");
    expect(await shownToA(b.id, (await row(b.id)).endsAt)).toMatchObject({ statusLabel: "N'a pas pu être lancée", canCancel: false });
  });

  // BUG (tour 2) : la règle « en attente + lancement en échec + fin passée →
  // « N'a pas pu être lancée », jamais « Terminée » (elle n'a jamais été
  // affichée) » ne tient que jusqu'au cycle suivant du worker. À la fin,
  // `scheduleExpressCleanups` crée une tâche de fin naturelle (pas marquée
  // `afterFailure`) ; elle réussit et passe la diffusion « terminée ».
  // L'affichage bascule alors sur « Terminée », sans message : même défaut que
  // celui corrigé au tour 2 pour le retrait après échec (message perdu au
  // cycle suivant). Seul chemin réel : la tâche échouée sans passer par le
  // handler (« interrompue trop souvent »), qui ne passe donc pas la
  // diffusion « en échec ».
  it("fin passée puis cycle suivant du worker : reste « N'a pas pu être lancée » (pas « Terminée »)", async () => {
    const b = await interruptedLaunch("5");
    clockShiftMs = 6 * 60_000;
    const later = new Date(Date.now() + clockShiftMs);
    expect(await shownToA(b.id, later)).toMatchObject({ statusLabel: "N'a pas pu être lancée" });
    await scheduleExpressCleanups(deps);
    await runAll();
    expect(await shownToA(b.id, later)).toMatchObject({ statusLabel: "N'a pas pu être lancée", message: EXPRESS_MESSAGES.failed });
  });
});
