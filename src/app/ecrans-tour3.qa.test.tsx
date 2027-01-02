// QA T05b, tour 3 : messages d'échec de capture (liste fermée), fenêtre de
// 7 jours (`createdSince`) et son isolation, état « en attente » / rafraîchissement. Même montage que `ecrans.test.tsx` :
// page → garde → session better-auth → base PGlite remplie par le worker
// (synchro contre le Xibo simulé). Seuls `next/headers` et `next/navigation`
// sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET, startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, screens, sessions } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { createXiboClient, type XiboClient } from "@/server/xibo";
import { XiboHttp, type XiboMethod } from "@/server/xibo/http";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { captureAndStore } from "@/worker/jobs/screenshot";
import { syncScreens } from "@/worker/sync";
import { type CaptureState } from "./(client)/ecrans/capture-messages";
import {
  CAPTURE_FAILED_GENERIC,
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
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
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
let outsideDir: string;
const ids = { vitrine: "", terrasse: "", caisse: "", ecranB: "" };
const previousStorageDir = process.env.STORAGE_DIR;
const previousThreshold = process.env.SCREEN_OFFLINE_AFTER_MIN;
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 20 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-ecrans-qa3-"));
  outsideDir = await mkdtemp(path.join(tmpdir(), "tevee-hors-stockage-"));
  process.env.STORAGE_DIR = storageDir;
  const { db } = f.handle;
  const insert = async (clientId: string, name: string, xiboDisplayId: number) =>
    (await db.insert(screens).values({ clientId, name, xiboDisplayId }).returning())[0]!.id;
  // Xibo simulé : 1 en ligne et à jour, 2 hors ligne (3 h), 3 en téléchargement.
  ids.vitrine = await insert(f.ids.A, "Vitrine", 1);
  ids.terrasse = await insert(f.ids.A, "Terrasse", 2);
  ids.caisse = await insert(f.ids.A, "Caisse", 3);
  ids.ecranB = await insert(f.ids.B, "Four à pain", 91); // jamais vu par Xibo

  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 2000, screenshotPollMs: 20 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
});

afterAll(async () => {
  consoleError.mockRestore();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
  if (outsideDir) await rm(outsideDir, { recursive: true, force: true });
  if (previousStorageDir === undefined) delete process.env.STORAGE_DIR;
  else process.env.STORAGE_DIR = previousStorageDir;
});

beforeEach(async () => {
  state.headers = new Headers();
  mock.clearFaults();
  await f.handle.db.delete(jobs);
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
});

afterEach(() => {
  if (previousThreshold === undefined) delete process.env.SCREEN_OFFLINE_AFTER_MIN;
  else process.env.SCREEN_OFFLINE_AFTER_MIN = previousThreshold;
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

async function outcome(run: () => unknown): Promise<string> {
  try {
    const result = await run();
    return renderToStaticMarkup(result as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/** HTML rendu, entités courantes décodées (pour chercher du texte). */
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function ecransRaw() {
  const { default: Page } = await import("./(client)/ecrans/page");
  return outcome(() => Page());
}
async function ecrans() {
  return decode(await ecransRaw());
}
async function rafraichir(screenId: string, espaceClientId: string): Promise<CaptureState | string> {
  const { rafraichirCapture } = await import("./(client)/ecrans/actions");
  const form = new FormData();
  form.set("screenId", screenId);
  form.set("espaceClientId", espaceClientId);
  try {
    return await rafraichirCapture({ status: "idle", message: null }, form);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const allJobs = () => f.handle.db.select().from(jobs);
const setScreen = (id: string, patch: Partial<typeof screens.$inferInsert>) =>
  f.handle.db.update(screens).set(patch).where(eq(screens.id, id));



const ctxA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });



const DAY = 86_400_000;
const ctxB = () => ({ userId: f.ids.userB, role: "client" as const, clientId: f.ids.B });
const ALLOWED_NOTES = new Set([
  clientCaptureFailure(CAPTURE_GAVE_UP_OFFLINE),
  clientCaptureFailure(CAPTURE_TIMEOUT),
  CAPTURE_FAILED_GENERIC,
]);
const JARGON = /xibo|\/api\/|\/display|https?:|PUT |GET |\b404\b|\b500\b|interne|tâche|undefined|null|\[object/i;

/** Tâche de capture insérée telle que le worker l'aurait laissée. */
async function insertJob(clientId: string, screenId: string, patch: Partial<typeof jobs.$inferInsert>) {
  const [row] = await f.handle.db
    .insert(jobs)
    .values({ type: "screenshot", clientId, payload: { screenId }, createdByRole: "client", ...patch })
    .returning();
  return row!;
}

/**
 * Erreur écrite par le client Xibo d'aujourd'hui pour cette réponse : vrai
 * code (`XiboHttp`), fausse fonction `fetch` (aucun réseau).
 * Copie de src/test-utils/xibo-error.ts (règle d'import de src/app : aucun
 * fichier de test importable ici, voir src/architecture/import-boundaries.ts).
 */
async function currentXiboError(method: XiboMethod, route: string, answer: { status: number; body: unknown }, retries = 0): Promise<Error> {
  const http = new XiboHttp({
    url: "http://localhost:4010",
    clientId: "exemple",
    clientSecret: "valeur-factice-des-tests",
    retries,
    retryBaseDelayMs: 0,
    fetch: async (input) =>
      String(input).endsWith("/authorize/access_token")
        ? Response.json({ access_token: "jeton-factice", expires_in: 3600 })
        : Response.json(answer.body, { status: answer.status }),
  });
  return http.request(method, route, { path: { displayId: 1 } }).then(
    () => new Error(`${method} ${route}\u00a0: aucune erreur`),
    (error: unknown) => error as Error,
  );
}

/** Le même 404 de Xibo, écrit par le client Xibo d'aujourd'hui (insécable avant « : », point final). */
const CURRENT_NOT_FOUND = (
  await currentXiboError("PUT", "/display/requestscreenshot/{displayId}", {
    status: 404,
    body: { error: { message: CAPTURE_GAVE_UP_OFFLINE } },
  })
).message;

/**
 * Délai de capture dépassé, écrit par le vrai worker (`captureAndStore`) :
 * faux client Xibo dont l'écran n'envoie jamais son image, horloge qui saute
 * d'une minute à chaque lecture (aucune attente réelle).
 */
async function currentCaptureTimeout(): Promise<string> {
  let clock = 0;
  const neverSent = {
    requestScreenshot: async () => undefined,
    listDisplays: async () => [{ displayId: 1, screenShotRequested: 1 }],
  } as unknown as XiboClient;
  const fakeDeps = {
    config: DEFAULT_WORKER_CONFIG,
    now: () => new Date((clock += 60_000)),
    sleep: async () => undefined,
  } as unknown as WorkerDeps;
  return captureAndStore(fakeDeps, neverSent, { id: "ecran-1", clientId: "client-a", xiboDisplayId: 1 }).then(
    () => "captureAndStore\u00a0: aucune erreur",
    (error: unknown) => (error as Error).message,
  );
}

/**
 * Le délai de capture suivi d'un détail de Xibo, écrit comme aujourd'hui.
 * Aucun code n'écrit cette phrase en entier (le worker écrit le délai seul) :
 * c'est un cas piège (phrase connue + jargon collé derrière). Ses deux
 * morceaux viennent du vrai code : le délai de `captureAndStore`, puis la
 * précision « Xibo indique… » coupée dans une erreur écrite par `XiboHttp`.
 */
const XIBO_DETAIL_TODAY = (
  await currentXiboError("PUT", "/display/requestscreenshot/{displayId}", {
    status: 404,
    body: { error: { message: "PUT /display/requestscreenshot/1" } },
  })
).message.replace(/^.*?(?=Xibo indique)/, "");
const CURRENT_TIMEOUT_WITH_DETAIL = `${await currentCaptureTimeout()} ${XIBO_DETAIL_TODAY}`;

describe("échec de capture : aucun texte technique ne passe jusqu'à la carte", () => {
  it("le 404 d'aujourd'hui, au texte exact", () => {
    expect(CURRENT_NOT_FOUND).toBe(
      `Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique\u00a0: « ${CAPTURE_GAVE_UP_OFFLINE} ».`,
    );
  });

  it("le délai de capture suivi d'un détail de Xibo, écrit comme aujourd'hui, au texte exact", () => {
    expect(CURRENT_TIMEOUT_WITH_DETAIL).toBe(
      "L'écran n'a pas envoyé sa capture à temps\u00a0; nouvel essai prévu. Xibo indique\u00a0: « PUT /display/requestscreenshot/1 ».",
    );
  });

  const tricky: (string | null)[] = [
    "",
    "   ",
    null,
    `${CAPTURE_TIMEOUT} Xibo indique : « PUT /display/requestscreenshot/1 »`,
    `Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique : « ${CAPTURE_GAVE_UP_OFFLINE} »`,
    // Les deux mêmes, écrits comme aujourd'hui (les deux lignes au-dessus : anciens textes en base, espace ordinaire),
    // produits par le vrai code (voir CURRENT_TIMEOUT_WITH_DETAIL et CURRENT_NOT_FOUND).
    CURRENT_TIMEOUT_WITH_DETAIL,
    CURRENT_NOT_FOUND,
    ` ${CAPTURE_TIMEOUT}`,
    `${CAPTURE_TIMEOUT} `,
    CAPTURE_TIMEOUT.toUpperCase(),
    `${CAPTURE_GAVE_UP_OFFLINE}\nhttps://cms.example.com/api/display`,
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "<script>alert(1)</script>",
    "x".repeat(5000),
  ];

  it.each(tricky.map((e) => [JSON.stringify(e)?.slice(0, 50), e]))("erreur %s : note autorisée, sans jargon", async (_l, error) => {
    await insertJob(f.ids.A, ids.vitrine, { status: "failed", error, finishedAt: new Date() });
    await setScreen(ids.vitrine, { lastScreenshotAt: null, lastScreenshotPath: null });
    const card = (await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) })).screens.find(
      (s) => s.name === "Vitrine",
    )!;
    expect(card.capture?.kind).toBe("failed");
    expect(ALLOWED_NOTES.has(card.capture!.note)).toBe(true);
    expect(card.capture!.note).not.toMatch(JARGON);
    if (error !== CAPTURE_TIMEOUT && error !== CAPTURE_GAVE_UP_OFFLINE) expect(card.capture!.note).toBe(CAPTURE_FAILED_GENERIC);
    await as("a");
    const html = await ecrans();
    expect(html.replace(/<[^>]+>/g, " ")).toContain(card.capture!.note);
    expect(html).not.toContain("<script>alert(1)");
  });

  it("vrai parcours : Xibo renvoie un message qui reprend une phrase de la liste → texte générique", async () => {
    await as("a");
    await rafraichir(ids.vitrine, f.ids.A);
    mock.control({
      type: "http",
      path: "/api/display/requestscreenshot/*",
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: CAPTURE_TIMEOUT, code: 404 }, message: CAPTURE_TIMEOUT }),
    });
    try {
      for (let i = 0; i < 8; i++) {
        const [job] = await allJobs();
        if (job!.status === "failed") break;
        await f.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, job!.id));
        await runNextJob(deps, JOB_HANDLERS);
      }
    } finally {
      mock.clearFaults();
    }
    const [job] = await allJobs();
    expect(job!.status).toBe("failed");
    expect(job!.error).not.toBe(CAPTURE_TIMEOUT);
    const card = (await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) })).screens.find(
      (s) => s.name === "Vitrine",
    )!;
    expect(card.capture).toEqual({ kind: "failed", note: CAPTURE_FAILED_GENERIC });
  });

  it("vrai parcours : écran resté hors ligne au-delà du délai → explication « hors ligne » pour le commerçant", async () => {
    await as("a");
    await rafraichir(ids.terrasse, f.ids.A);
    const later = { ...deps, now: () => new Date(Date.now() + deps.config.screenshotGiveUpAfterMs + 60_000) };
    await runNextJob(later, JOB_HANDLERS);
    const [job] = await allJobs();
    expect(job).toMatchObject({ status: "failed", error: CAPTURE_GAVE_UP_OFFLINE });
    const html = (await ecrans()).replace(/<[^>]+>/g, " ");
    expect(html).toContain(clientCaptureFailure(CAPTURE_GAVE_UP_OFFLINE));
  });
});

describe("fenêtre de 7 jours (createdSince) : isolation et limites", () => {
  it("client A ne lit jamais les tâches de B, même récentes ; admin dans l'espace de A non plus ; admin global voit tout", async () => {
    const bJob = await insertJob(f.ids.B, ids.ecranB, { status: "failed", error: "secret de B", finishedAt: new Date() });
    const aJob = await insertJob(f.ids.A, ids.vitrine, { status: "failed", error: CAPTURE_TIMEOUT, finishedAt: new Date() });
    const since = new Date(Date.now() - 7 * DAY);
    const data = createDataAccess(f.handle.db);
    const listA = await data.jobs.list(ctxA(), { type: "screenshot", createdSince: since });
    expect(listA.map((j) => j.id)).toEqual([aJob.id]);
    const listB = await data.jobs.list(ctxB(), { type: "screenshot", createdSince: since });
    expect(listB.map((j) => j.id)).toEqual([bJob.id]);
    await asAdminIn(f.ids.A);
    const html = await ecrans();
    expect(html).not.toContain("Four à pain");
    expect(html).not.toContain("secret de B");
    const adminGlobal = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    const all = await data.jobs.list(adminGlobal, { type: "screenshot", createdSince: since });
    expect(all.map((j) => j.id).sort()).toEqual([aJob.id, bJob.id].sort());
    // Une date de début dans le futur ne fait rien apparaître d'autre.
    expect(await data.jobs.list(ctxA(), { type: "screenshot", createdSince: new Date(Date.now() + DAY) })).toEqual([]);
  });

  it("tâche de B posée sur l'écran de A (payload forgé) : ignorée sur la carte de A", async () => {
    await insertJob(f.ids.B, ids.vitrine, { status: "failed", error: "fuite ?", finishedAt: new Date() });
    await insertJob(f.ids.B, ids.terrasse, { status: "pending" });
    const o = await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) });
    for (const s of o.screens) expect(s.capture, s.name).toBeNull();
    expect(o.captureInProgress).toBe(false);
  });

  it("échec de plus de 7 jours, plus récent que la dernière capture : plus de message, mais la capture affichée porte sa date (pas de faux « à jour »)", async () => {
    const now = new Date();
    await setScreen(ids.caisse, {
      lastScreenshotAt: new Date(now.getTime() - 10 * DAY),
      lastScreenshotPath: "screenshots/0000000a-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png",
    });
    try {
      await insertJob(f.ids.A, ids.caisse, {
        status: "failed",
        error: CAPTURE_TIMEOUT,
        createdAt: new Date(now.getTime() - 8 * DAY),
        finishedAt: new Date(now.getTime() - 8 * DAY + 60_000),
      });
      const card = (await loadScreensOverview(ctxA(), now, { data: createDataAccess(f.handle.db) })).screens.find(
        (s) => s.name === "Caisse",
      )!;
      expect(card.capture).toBeNull();
      // L'heure seule (« 17:58 ») laisserait croire à une capture du jour.
      expect(card.screenshot!.takenAt).toMatch(/^\d{1,2} \S+ à \d{2}:\d{2}$/);
      // Même échec mais créé il y a 6 jours : affiché.
      await insertJob(f.ids.A, ids.caisse, {
        status: "failed",
        error: CAPTURE_TIMEOUT,
        createdAt: new Date(now.getTime() - 6 * DAY),
        finishedAt: new Date(now.getTime() - 6 * DAY + 60_000),
      });
      const card2 = (await loadScreensOverview(ctxA(), now, { data: createDataAccess(f.handle.db) })).screens.find(
        (s) => s.name === "Caisse",
      )!;
      expect(card2.capture).toMatchObject({ kind: "failed" });
    } finally {
      await setScreen(ids.caisse, { lastScreenshotAt: null, lastScreenshotPath: null });
    }
  });

  it("tâche active vieille de plus de 7 jours (worker arrêté) : la carte l'affiche (T12), un clic la remplace (T14k)", async () => {
    const stale = await insertJob(f.ids.A, ids.vitrine, { status: "pending", createdAt: new Date(Date.now() - 8 * DAY) });
    const card = (await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) })).screens.find(
      (s) => s.name === "Vitrine",
    )!;
    // T12 : une demande encore active n'est plus cachée, quel que soit son âge (le
    // worker l'abandonne après 7 jours quand il tourne : voir src/worker/alerts.test.ts).
    expect(card.capture?.kind === "running" || card.capture?.kind === "waiting").toBe(true);
    await as("a");
    const r = (await rafraichir(ids.vitrine, f.ids.A)) as CaptureState;
    // T14k (reprise T05b, changement de comportement voulu) : avant, l'anti-rebond
    // voyait encore la vieille tâche (« déjà demandée », aucune nouvelle tâche).
    // Désormais la vieille demande est abandonnée et une nouvelle est créée.
    expect(r.status).toBe("requested");
    const all = await allJobs();
    expect(all).toHaveLength(2);
    expect(all.find((j) => j.id === stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED });
    expect(all.filter((j) => j.status === "pending").map((j) => j.payload.screenId)).toEqual([ids.vitrine]);
    // Un second clic retrouve la nouvelle demande : « déjà demandée », rien de plus.
    expect(((await rafraichir(ids.vitrine, f.ids.A)) as CaptureState).status).toBe("already");
    expect(await allJobs()).toHaveLength(2);
  });
});

describe("état « en attente » et rafraîchissement automatique", () => {
  it("tâche pending sur écran hors ligne : « en attente de connexion », pas de rafraîchissement ; écran connecté : « en cours », rafraîchissement", async () => {
    await as("a");
    await rafraichir(ids.terrasse, f.ids.A);
    let o = await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) });
    expect(o.screens.find((s) => s.name === "Terrasse")!.capture).toMatchObject({ kind: "waiting" });
    expect(o.captureInProgress).toBe(false);
    await rafraichir(ids.vitrine, f.ids.A);
    o = await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) });
    expect(o.screens.find((s) => s.name === "Vitrine")!.capture).toMatchObject({ kind: "running" });
    expect(o.captureInProgress).toBe(true);
  });

  it("écran indisponible (introuvable dans Xibo) avec une tâche pending : « en attente », pas « en cours »", async () => {
    await setScreen(ids.caisse, { xiboMissingAt: new Date() });
    try {
      await insertJob(f.ids.A, ids.caisse, { status: "pending" });
      const o = await loadScreensOverview(ctxA(), new Date(), { data: createDataAccess(f.handle.db) });
      expect(o.screens.find((s) => s.name === "Caisse")!.capture).toMatchObject({ kind: "waiting" });
      expect(o.captureInProgress).toBe(false);
    } finally {
      await setScreen(ids.caisse, { xiboMissingAt: null });
    }
  });
});
