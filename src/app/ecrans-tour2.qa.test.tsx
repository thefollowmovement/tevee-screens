// QA T05b, tour 2 : nouveautés du tour 2 (état de la capture sur la carte,
// rafraîchissement, garde des identifiants, route de l'image durcie). Même montage que `ecrans.test.tsx` :
// page → garde → session better-auth → base PGlite remplie par le worker
// (synchro contre le Xibo simulé). Seuls `next/headers` et `next/navigation`
// sont simulés.
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { syncScreens } from "@/worker/sync";
import { CAPTURE_NOT_FOUND, type CaptureState } from "./(client)/ecrans/capture-messages";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";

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

// PNG 1×1 valide.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-ecrans-qa2-"));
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
async function ecran(id: string) {
  const { default: Page } = await import("./(client)/ecrans/[id]/page");
  return outcome(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }));
}
async function capture(id: string) {
  const { GET } = await import("./(client)/ecrans/[id]/capture/route");
  // (Un surrogate isolé ne s'encode pas dans une URL : seul `params` compte ici.)
  const encoded = (() => {
    try {
      return encodeURIComponent(id);
    } catch {
      return "x";
    }
  })();
  return GET(new Request(`http://localhost/ecrans/${encoded}/capture`), { params: Promise.resolve({ id }) });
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
const getScreen = async (id: string) => (await f.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

/** Fait prendre une vraie capture par le worker pour l'écran donné (en tant qu'admin dans l'espace du client). */
async function takeCapture(screenId: string, clientId: string) {
  await asAdminIn(clientId);
  expect(await rafraichir(screenId, clientId)).toMatchObject({ status: "requested" });
  expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
  const [job] = await allJobs();
  expect(job).toMatchObject({ status: "succeeded" });
  await f.handle.db.delete(jobs);
}


const ctxA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
const overviewA = (now = new Date()) =>
  loadScreensOverview(ctxA(), now, { data: createDataAccess(f.handle.db), offlineAfterMinutes: 10 });
const cardOf = async (name: string) => (await overviewA()).screens.find((s) => s.name === name)!;

/** Fait échouer définitivement la tâche de capture en attente (Xibo refuse la demande). */
async function failPendingCapture() {
  mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 404 });
  try {
    for (let i = 0; i < 8; i++) {
      const [job] = await allJobs();
      if (!job || job.status === "failed") break;
      await f.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, job.id));
      await runNextJob(deps, JOB_HANDLERS);
    }
  } finally {
    mock.clearFaults();
  }
  const [job] = await allJobs();
  expect(job!.status).toBe("failed");
  return job!;
}

describe("état de la capture sur la carte", () => {
  it("capture qui arrive pendant le rafraîchissement : « en cours » puis nouvelle image, plus rien en cours", async () => {
    await takeCapture(ids.vitrine, f.ids.A);
    const before = await getScreen(ids.vitrine);
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
    let o = await overviewA();
    expect(o.captureInProgress).toBe(true);
    expect(o.screens.find((s) => s.name === "Vitrine")!.capture).toMatchObject({ kind: "running" });
    // La page affichée garde l'ancienne image avec la mention « mise à jour en cours ».
    let html = await ecrans();
    expect(html).toContain(`capture?v=${before.lastScreenshotAt!.getTime()}`);
    expect(html).toMatch(/Capture de [^<]*· mise à jour en cours/);
    // Le worker passe pendant que la page se rafraîchit.
    await new Promise((r) => setTimeout(r, 5));
    expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
    const after = await getScreen(ids.vitrine);
    o = await overviewA();
    expect(o.captureInProgress).toBe(false);
    expect(o.screens.find((s) => s.name === "Vitrine")!.capture).toBeNull();
    html = await ecrans();
    expect(html).toContain(`capture?v=${after.lastScreenshotAt!.getTime()}`);
    expect(html).not.toContain(`capture?v=${before.lastScreenshotAt!.getTime()}`);
    expect(html).not.toContain("mise à jour en cours");
    expect((await capture(ids.vitrine)).status).toBe(200);
  });

  it("écran hors ligne : « en attente de connexion », la page se rafraîchit, 2e clic cohérent", async () => {
    await as("a");
    await rafraichir(ids.terrasse, f.ids.A);
    await runNextJob(deps, JOB_HANDLERS);
    expect((await allJobs())[0]!.status).toBe("waiting");
    expect((await cardOf("Terrasse")).capture).toMatchObject({ kind: "waiting" });
    const second = (await rafraichir(ids.terrasse, f.ids.A)) as CaptureState;
    expect(second).toMatchObject({ status: "already" });
    expect(second.message).toMatch(/connecté/);
    expect(second.message).not.toMatch(/bientôt|d'ici une minute/);
  });

  it("échec de capture affiché au client : texte compréhensible, sans jargon Xibo ni adresse technique", async () => {
    await as("a");
    await rafraichir(ids.vitrine, f.ids.A);
    await failPendingCapture();
    const html = (await ecrans()).replace(/<[^>]+>/g, " ");
    const note = (await cardOf("Vitrine")).capture;
    expect(note).toMatchObject({ kind: "failed" });
    expect(html).toContain("La dernière capture n'a pas pu être prise");
    // Décision T05b : pas de jargon Xibo pour le commerçant.
    expect(note!.note).not.toMatch(/xibo|\/api\/|https?:|PUT |GET |\b404\b|\b500\b/i);
  });

  it("un échec plus ancien que la dernière capture n'est plus affiché ; un nouveau clic efface l'échec", async () => {
    await as("a");
    await rafraichir(ids.caisse, f.ids.A);
    const failed = await failPendingCapture();
    expect((await cardOf("Caisse")).capture).toMatchObject({ kind: "failed" });
    // Une capture plus récente que l'échec : plus de message d'échec.
    await setScreen(ids.caisse, { lastScreenshotAt: new Date((failed.finishedAt ?? failed.updatedAt).getTime() + 1000) });
    expect((await cardOf("Caisse")).capture).toBeNull();
    await setScreen(ids.caisse, { lastScreenshotAt: null });
    expect((await cardOf("Caisse")).capture).toMatchObject({ kind: "failed" });
    expect(await rafraichir(ids.caisse, f.ids.A)).toMatchObject({ status: "requested" });
    expect((await cardOf("Caisse")).capture).toMatchObject({ kind: "running" });
  });

  it("écran réattribué à B : B ne voit ni l'échec ni la tâche de A (aucune fuite du message d'erreur)", async () => {
    await as("a");
    await rafraichir(ids.caisse, f.ids.A);
    await failPendingCapture();
    await setScreen(ids.caisse, { clientId: f.ids.B });
    try {
      await as("b");
      const html = await ecrans();
      expect(html).toContain("Caisse");
      expect(html).not.toContain("La dernière capture n'a pas pu être prise");
      expect(html).not.toContain("mise à jour en cours");
      const ctxB = { userId: f.ids.userB, role: "client" as const, clientId: f.ids.B };
      const o = await loadScreensOverview(ctxB, new Date(), { data: createDataAccess(f.handle.db) });
      expect(o.screens.find((s) => s.name === "Caisse")!.capture).toBeNull();
      expect(o.captureInProgress).toBe(false);
    } finally {
      await setScreen(ids.caisse, { clientId: f.ids.A });
    }
  });

  it("admin dans l'espace de A : voit l'état des captures de A seulement", async () => {
    await as("b");
    await rafraichir(ids.ecranB, f.ids.B);
    await asAdminIn(f.ids.A);
    const html = await ecrans();
    expect(html).not.toContain("Four à pain");
    expect(html).not.toContain("en attente de connexion");
    expect(html).not.toContain("mise à jour en cours");
  });

  it("actualiserEcrans : non connecté → /connexion ; connecté → ne crée ni ne modifie rien", async () => {
    const { actualiserEcrans } = await import("./(client)/ecrans/actions");
    await as("anonyme");
    await expect(actualiserEcrans()).rejects.toMatchObject({ url: "/connexion" });
    await as("a");
    await expect(actualiserEcrans()).resolves.toBeUndefined();
    expect(await allJobs()).toHaveLength(0);
  });
});

describe("garde des identifiants (assertIdentifier) depuis la page, l'image et l'action", () => {
  it("identifiants valides mais inconnus (UUID, demo-screen-…, accents, emoji, 128 car.) : 404 / « introuvable », pas d'erreur", async () => {
    await as("a");
    for (const id of [
      "00000000-0000-4000-8000-000000000000",
      "demo-screen-comptoir-vitrine",
      "écran-été-à-paris",
      "Écran 📺",
      "x".repeat(128),
      " ",
      "​",
    ]) {
      const label = JSON.stringify(id.slice(0, 16));
      expect(await ecran(id), label).toBe("404");
      expect((await capture(id)).status, label).toBe(404);
      expect(await rafraichir(id, f.ids.A), label).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("identifiants mal formés (NUL, tabulation, retour ligne, C1, surrogate isolé, 129 car.) : 404 / « introuvable », jamais 500", async () => {
    await as("a");
    for (const id of ["abc\u0000def", "a\tb", "a\r\nb", "a\u0085b", "\ud800", "a\udfffb", "x".repeat(129), "é".repeat(129)]) {
      const label = JSON.stringify(id.slice(0, 16));
      expect(await ecran(id), label).toBe("404");
      expect((await capture(id)).status, label).toBe(404);
      expect(await rafraichir(id, f.ids.A), label).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("vrai écran : son identifiant (UUID) reste accepté partout", async () => {
    await as("a");
    expect(await ecran(ids.vitrine)).toContain("Vitrine");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
  });
});

describe("route de l'image durcie", () => {
  afterEach(async () => {
    await setScreen(ids.caisse, { lastScreenshotPath: null, lastScreenshotAt: null });
  });
  async function serveAt(relative: string) {
    await setScreen(ids.caisse, { lastScreenshotPath: relative, lastScreenshotAt: new Date() });
    return capture(ids.caisse);
  }

  it("lien symbolique au nom valide vers un VRAI PNG hors du stockage : 404", async () => {
    await as("a");
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const outside = path.join(outsideDir, "photo.png");
    await writeFile(outside, PNG_1X1);
    const rel = "screenshots/0000000c-cccc-4ccc-8ccc-cccccccccccc.png";
    await symlink(outside, path.join(storageDir, rel));
    expect((await serveAt(rel)).status).toBe(404);
  });

  it("lien symbolique vers un PNG DANS le stockage : refusé aussi (jamais de lien suivi)", async () => {
    await as("a");
    const target = "screenshots/0000000d-dddd-4ddd-8ddd-dddddddddddd.png";
    await writeFile(path.join(storageDir, target), PNG_1X1);
    const rel = "screenshots/0000000e-eeee-4eee-8eee-eeeeeeeeeeee.png";
    await symlink(path.join(storageDir, target), path.join(storageDir, rel));
    expect((await serveAt(rel)).status).toBe(404);
    expect((await serveAt(target)).status).toBe(200);
  });

  it("taille : exactement 10 Mo servie, 10 Mo + 1 octet refusée ; un dossier au nom de capture : 404", async () => {
    await as("a");
    const exact = "screenshots/0000000f-ffff-4fff-8fff-ffffffffffff.png";
    const big = Buffer.alloc(MAX_SCREENSHOT_BYTES);
    PNG_1X1.copy(big);
    await writeFile(path.join(storageDir, exact), big);
    const ok = await serveAt(exact);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-length")).toBe(String(MAX_SCREENSHOT_BYTES));
    await ok.arrayBuffer();
    const over = "screenshots/00000010-ffff-4fff-8fff-ffffffffffff.png";
    await writeFile(path.join(storageDir, over), Buffer.concat([big, Buffer.from([0])]));
    expect((await serveAt(over)).status).toBe(404);
    const dir = "screenshots/00000011-ffff-4fff-8fff-ffffffffffff.png";
    await mkdir(path.join(storageDir, dir), { recursive: true });
    expect((await serveAt(dir)).status).toBe(404);
  });
});
