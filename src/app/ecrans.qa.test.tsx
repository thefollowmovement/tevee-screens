// QA T05b : cas limites de la page « Mes écrans », de l'action « Rafraîchir la
// capture » et de la route de l'image. Même montage que `ecrans.test.tsx` :
// page → garde → session better-auth → base PGlite remplie par le worker
// (synchro contre le Xibo simulé). Seuls `next/headers` et `next/navigation`
// sont simulés.
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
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
import { CAPTURE_NOT_FOUND, CAPTURE_REQUESTED, type CaptureState } from "./(client)/ecrans/capture-messages";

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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-ecrans-qa-"));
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
  return GET(new Request(`http://localhost/ecrans/${encodeURIComponent(id)}/capture`), { params: Promise.resolve({ id }) });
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

const weirdIds = [
  "-1",
  "0",
  "1e309",
  "9".repeat(5000),
  "../../etc/passwd",
  "' OR '1'='1",
  "%00",
  " ",
  "🖥️",
];

describe("isolation : client B, admin dans l'espace de A", () => {
  it("client B ne peut ni ouvrir, ni voir l'image, ni rafraîchir la capture d'un écran de A qui a une vraie capture", async () => {
    await takeCapture(ids.vitrine, f.ids.A);
    await as("a");
    expect((await capture(ids.vitrine)).status).toBe(200);

    await as("b");
    expect(await ecran(ids.vitrine)).toBe("404");
    const img = await capture(ids.vitrine);
    expect(img.status).toBe(404);
    expect(img.headers.get("content-type")).not.toMatch(/^image\//);
    expect(await rafraichir(ids.vitrine, f.ids.B)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    // B envoie l'espace de A (formulaire forgé) : refusé aussi.
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "error" });
    expect(await allJobs()).toHaveLength(0);
    const b = await ecrans();
    expect(b).not.toContain(ids.vitrine);
    expect(b).not.toContain("Vitrine");
  });

  it("admin dans l'espace de A : capture de B → 404 ; dans l'espace de B → 200", async () => {
    // Capture de B déposée comme le ferait le worker (B est hors ligne dans le mock).
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const p = "screenshots/0000000b-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png";
    await writeFile(path.join(storageDir, p), PNG_1X1);
    await setScreen(ids.ecranB, { lastScreenshotPath: p, lastScreenshotAt: new Date() });
    await asAdminIn(f.ids.A);
    expect((await capture(ids.ecranB)).status).toBe(404);
    expect(await ecran(ids.ecranB)).toBe("404");
    expect(await rafraichir(ids.ecranB, f.ids.A)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    expect(await allJobs()).toHaveLength(0);
    await asAdminIn(f.ids.B);
    expect((await capture(ids.ecranB)).status).toBe(200);
  });

  it("identifiants farfelus (négatif, énorme, NUL, injection, traversée) : 404 / « introuvable », jamais d'erreur 500", async () => {
    await as("a");
    for (const id of weirdIds) {
      expect(await ecran(id), JSON.stringify(id.slice(0, 20))).toBe("404");
      const r = await capture(id);
      expect(r.status, JSON.stringify(id.slice(0, 20))).toBe(404);
      expect(await rafraichir(id, f.ids.A), JSON.stringify(id.slice(0, 20))).toEqual({
        status: "error",
        message: CAPTURE_NOT_FOUND,
      });
    }
    expect(await allJobs()).toHaveLength(0);
  });

  it("identifiant avec un caractère NUL (/ecrans/abc%00def) : 404 / « introuvable », pas d'erreur 500", async () => {
    await as("a");
    const results: Record<string, unknown> = {};
    for (const id of ["abc\u0000def", "\u0000"]) {
      const key = JSON.stringify(id);
      results[`page ${key}`] = await ecran(id).catch((e: Error) => `exception: ${e.message.split("\n")[0]!.slice(0, 40)}`);
      results[`image ${key}`] = await capture(id).then((r) => r.status, (e: Error) => `exception: ${e.message.split("\n")[0]!.slice(0, 40)}`);
      results[`action ${key}`] = await rafraichir(id, f.ids.A);
    }
    expect(results).toEqual({
      'page "abc\\u0000def"': "404",
      'image "abc\\u0000def"': 404,
      'action "abc\\u0000def"': { status: "error", message: CAPTURE_NOT_FOUND },
      'page "\\u0000"': "404",
      'image "\\u0000"': 404,
      'action "\\u0000"': { status: "error", message: CAPTURE_NOT_FOUND },
    });
    expect(await allJobs()).toHaveLength(0);
  });

  it("écran désattribué entre l'affichage de la page et le clic : refus, image 404, page 404", async () => {
    await takeCapture(ids.caisse, f.ids.A);
    await as("a");
    const html = await ecrans();
    expect(html).toContain(`/ecrans/${ids.caisse}/capture`);
    const previous = await getScreen(ids.caisse);
    await setScreen(ids.caisse, { clientId: null });
    try {
      expect(await rafraichir(ids.caisse, f.ids.A)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
      expect((await capture(ids.caisse)).status).toBe(404);
      expect(await ecran(ids.caisse)).toBe("404");
      expect(await ecrans()).not.toContain(ids.caisse);
      expect(await allJobs()).toHaveLength(0);
    } finally {
      await setScreen(ids.caisse, { clientId: previous.clientId });
    }
  });

  it("écran réattribué à B pendant qu'une demande de A est en attente : B peut demander ; la tâche de A est refusée par le worker", async () => {
    await as("a");
    expect(await rafraichir(ids.terrasse, f.ids.A)).toMatchObject({ status: "requested" });
    await setScreen(ids.terrasse, { clientId: f.ids.B });
    try {
      await as("b");
      // La demande en attente de A ne bloque pas B (et ne lui est pas montrée comme « déjà demandée »).
      expect(await rafraichir(ids.terrasse, f.ids.B)).toMatchObject({ status: "requested" });
      // Le worker prend d'abord la tâche de A : refusée (écran plus à A), sans écrire de capture.
      expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
      const rows = await allJobs();
      const jobA = rows.find((j) => j.clientId === f.ids.A)!;
      expect(jobA.status).toBe("failed");
      expect((await getScreen(ids.terrasse)).lastScreenshotPath).toBeNull();
    } finally {
      await setScreen(ids.terrasse, { clientId: f.ids.A });
    }
  });
});

describe("route de l'image : fichiers piégés", () => {
  const uuidPath = (n: number) => `screenshots/0000000${n}-0000-4000-8000-000000000000.png`;

  async function serve(relative: string, content: Buffer | string | null) {
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    if (content !== null) await writeFile(path.join(storageDir, relative), content);
    await setScreen(ids.caisse, { lastScreenshotPath: relative, lastScreenshotAt: new Date() });
    return capture(ids.caisse);
  }

  afterEach(async () => {
    await setScreen(ids.caisse, { lastScreenshotPath: null, lastScreenshotAt: null });
  });

  it("chemins absolus et traversées encodées : 404", async () => {
    await as("a");
    for (const p of [
      path.join(storageDir, uuidPath(1)),
      "screenshots/../../" + path.basename(outsideDir) + "/x.png",
      "screenshots%2F..%2Fsecret.png",
      "./" + uuidPath(1),
      uuidPath(1).toUpperCase(),
    ]) {
      await writeFile(path.join(outsideDir, "x.png"), PNG_1X1);
      const r = await serve(p, null);
      expect(r.status, p).toBe(404);
    }
  });

  it("lien symbolique (nom valide) vers un fichier HORS du stockage qui n'est pas une image : 404", async () => {
    await as("a");
    const secret = path.join(outsideDir, "secret.txt");
    await writeFile(secret, "MOT_DE_PASSE=exemple");
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const link = uuidPath(2);
    await symlink(secret, path.join(storageDir, link));
    const r = await serve(link, null);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("MOT_DE_PASSE");
  });

  it("fichier de 0 octet, en-tête PNG tronqué (< 8 octets), GIF, SVG avec script, HTML : 404 avec nosniff", async () => {
    await as("a");
    const cases: [string, Buffer | string][] = [
      ["vide", Buffer.alloc(0)],
      ["png-tronque-4", PNG_1X1.subarray(0, 4)],
      ["gif", Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")],
      ["svg", "<svg><script>alert(1)</script></svg>"],
      ["html", "<!doctype html><script>alert(1)</script>"],
    ];
    for (const [i, [label, content]] of cases.entries()) {
      const r = await serve(`screenshots/0000000${i}-1111-4111-8111-111111111111.png`, content);
      expect(r.status, label).toBe(404);
      expect(r.headers.get("x-content-type-options"), label).toBe("nosniff");
      expect(r.headers.get("cache-control"), label).toMatch(/^private/);
      expect(r.headers.get("content-type"), label).toMatch(/^text\/plain/);
    }
  });

  it("image tronquée mais à l'en-tête valide : servie telle quelle, longueur exacte, type selon les octets (pas l'extension)", async () => {
    await as("a");
    const truncated = PNG_1X1.subarray(0, 20);
    const r = await serve("screenshots/00000003-2222-4222-8222-222222222222.jpg", truncated);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("content-length")).toBe("20");
    expect(Buffer.from(await r.arrayBuffer()).equals(truncated)).toBe(true);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const j = await serve("screenshots/00000004-2222-4222-8222-222222222222.png", jpeg);
    expect(j.status).toBe(200);
    expect(j.headers.get("content-type")).toBe("image/jpeg");
  });

  it("réponse 200 : nosniff, Cache-Control private (jamais public), inline", async () => {
    await as("a");
    const r = await serve("screenshots/00000005-3333-4333-8333-333333333333.png", PNG_1X1);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const cc = r.headers.get("cache-control")!;
    expect(cc).toMatch(/\bprivate\b/);
    expect(cc).not.toMatch(/\bpublic\b|s-maxage/);
    expect(r.headers.get("content-disposition")).toBe("inline");
  });

  it("la route n'exporte que GET (POST/PUT/DELETE → 405 côté Next ; HEAD dérivé de GET)", async () => {
    const mod = (await import("./(client)/ecrans/[id]/capture/route")) as Record<string, unknown>;
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(mod[m], m).toBeUndefined();
    expect(typeof mod.GET).toBe("function");
  });
});

describe("anti-rebond « Rafraîchir la capture »", () => {
  it("5 clics simultanés : une seule tâche, un seul « demandée », 4 « déjà demandée »", async () => {
    await as("a");
    const results = await Promise.all(Array.from({ length: 5 }, () => rafraichir(ids.vitrine, f.ids.A)));
    const statuses = results.map((r) => (typeof r === "string" ? r : r.status)).sort();
    expect(statuses).toEqual(["already", "already", "already", "already", "requested"]);
    expect(await allJobs()).toHaveLength(1);
  });

  it("une tâche précédente en échec ne bloque pas : nouveau clic → nouvelle tâche", async () => {
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
    // Xibo refuse la demande (4xx) : la tâche échoue définitivement.
    mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 404, times: 5 });
    await runNextJob(deps, JOB_HANDLERS);
    let [job] = await allJobs();
    for (let i = 0; i < 6 && job!.status !== "failed"; i++) {
      await f.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, job!.id));
      await runNextJob(deps, JOB_HANDLERS);
      [job] = await allJobs();
    }
    expect(job!.status).toBe("failed");
    mock.clearFaults();
    expect(await rafraichir(ids.vitrine, f.ids.A)).toEqual({ status: "requested", message: CAPTURE_REQUESTED });
    expect(await allJobs()).toHaveLength(2);
  });

  it("écran resté hors ligne au-delà du délai d'abandon : la tâche « en attente » échoue et ne bloque plus", async () => {
    await as("a");
    expect(await rafraichir(ids.terrasse, f.ids.A)).toMatchObject({ status: "requested" });
    await runNextJob(deps, JOB_HANDLERS);
    let [job] = await allJobs();
    expect(job!.status).toBe("waiting");
    expect(await rafraichir(ids.terrasse, f.ids.A)).toMatchObject({ status: "already" });
    const later = { ...deps, now: () => new Date(Date.now() + deps.config.screenshotGiveUpAfterMs + 60_000) };
    await runNextJob(later, JOB_HANDLERS);
    [job] = await allJobs();
    expect(job!.status).toBe("failed");
    expect(await rafraichir(ids.terrasse, f.ids.A)).toMatchObject({ status: "requested" });
  });

  it("tâche terminée (succès) : on peut redemander une capture", async () => {
    await takeCapture(ids.vitrine, f.ids.A);
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toEqual({ status: "requested", message: CAPTURE_REQUESTED });
  });

  it("écran hors ligne, 2e clic : le message ne promet pas une capture « bientôt » (pas de faux succès)", async () => {
    await as("a");
    const first = await rafraichir(ids.terrasse, f.ids.A);
    expect(first).toMatchObject({ status: "requested" });
    expect((first as CaptureState).message).toMatch(/connecté/);
    const second = (await rafraichir(ids.terrasse, f.ids.A)) as CaptureState;
    expect(second.status).toBe("already");
    // Le 1er message dit « dès que l'écran sera de nouveau connecté » ; le 2e ne
    // doit pas le contredire en promettant une image « bientôt » / « d'ici une minute ».
    expect(second.message).not.toMatch(/bientôt|d'ici une minute/);
  });

  it("base indisponible pendant la demande : message d'erreur, jamais « demandée »", async () => {
    await as("a");
    const auth = await import("@/server/auth");
    const spy = vi.spyOn(auth, "getDataAccess").mockImplementation(() => {
      const real = createDataAccess(f.handle.db);
      return {
        ...real,
        jobs: {
          ...real.jobs,
          create: async () => {
            throw new Error("connexion perdue");
          },
        },
      } as ReturnType<typeof createDataAccess>;
    });
    try {
      const r = (await rafraichir(ids.vitrine, f.ids.A)) as CaptureState;
      expect(r.status).toBe("error");
      expect(r.message).not.toMatch(/demandée/);
    } finally {
      spy.mockRestore();
    }
    expect(await allJobs()).toHaveLength(0);
  });
});

describe("voyants et textes : cas limites", () => {
  const ctxA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
  async function at(now: Date, threshold = 10) {
    const o = await loadScreensOverview(ctxA(), now, { data: createDataAccess(f.handle.db), offlineAfterMinutes: threshold });
    return { o, byName: new Map(o.screens.map((s) => [s.name, s])) };
  }

  it("dernier contact dans le futur (horloge Xibo en avance) : +4 min toléré, +6 min → hors ligne sans durée négative", async () => {
    const vitrine = await getScreen(ids.vitrine);
    const seen = vitrine.lastSeenAt!;
    try {
      const now = new Date();
      await setScreen(ids.vitrine, { lastSeenAt: new Date(now.getTime() + 4 * 60_000) });
      expect((await at(now)).byName.get("Vitrine")).toMatchObject({ state: "online", lastContact: "à l'instant" });
      await setScreen(ids.vitrine, { lastSeenAt: new Date(now.getTime() + 6 * 60_000) });
      expect((await at(now)).byName.get("Vitrine")).toMatchObject({
        state: "offline",
        offlineFor: null,
        lastContact: "heure inconnue",
      });
      // Page : alerte « ne répond pas » sans durée, pas de « -6 min ».
      await as("a");
      const html = (await ecrans()).replace(/<[^>]+>/g, "");
      expect(html).toContain("L'écran « Vitrine » ne répond pas —");
      expect(html).not.toMatch(/-\s?\d+ min|NaN|Invalid/);
    } finally {
      await setScreen(ids.vitrine, { lastSeenAt: seen });
    }
  });

  it("introuvable dans Xibo : « Écran introuvable », compté ni à jour ni hors ligne, pas de bandeau « hors ligne »", async () => {
    await setScreen(ids.vitrine, { xiboMissingAt: new Date() });
    try {
      const { o, byName } = await at(new Date());
      expect(byName.get("Vitrine")).toMatchObject({ state: "missing", stateLabel: "Écran introuvable", offlineFor: null });
      expect(o.upToDate).toBe(0);
      await as("a");
      const html = await ecrans();
      expect(html).not.toContain("L'écran « Vitrine » ne répond");
    } finally {
      await setScreen(ids.vitrine, { xiboMissingAt: null });
    }
  });

  it("téléchargement : en ligne mais statut média « pas à jour » ou inconnu → « Téléchargement », jamais « à jour »", async () => {
    const prev = (await getScreen(ids.vitrine)).mediaStatus;
    try {
      for (const mediaStatus of ["downloading", "out_of_date", null] as const) {
        await setScreen(ids.vitrine, { mediaStatus });
        expect((await at(new Date())).byName.get("Vitrine"), String(mediaStatus)).toMatchObject({
          state: "downloading",
          stateLabel: "Téléchargement",
        });
      }
    } finally {
      await setScreen(ids.vitrine, { mediaStatus: prev });
    }
  });

  it("téléchargement mais hors ligne depuis 11 min : hors ligne prime", async () => {
    const caisse = await getScreen(ids.caisse);
    const { byName } = await at(new Date(caisse.lastSeenAt!.getTime() + 11 * 60_000));
    expect(byName.get("Caisse")).toMatchObject({ state: "offline", offlineFor: "11 min" });
  });

  it("SCREEN_OFFLINE_AFTER_MIN invalide : la page s'affiche avec le seuil par défaut ; réglé à 240 : Terrasse (3 h) en ligne si connectée", async () => {
    await as("a");
    process.env.SCREEN_OFFLINE_AFTER_MIN = "abc";
    expect(await ecrans()).toContain("hors ligne");
    process.env.SCREEN_OFFLINE_AFTER_MIN = "240";
    const prev = await getScreen(ids.terrasse);
    await setScreen(ids.terrasse, { online: true, mediaStatus: "up_to_date" });
    try {
      const html = await ecrans();
      expect(html).not.toContain("L'écran « Terrasse » ne répond");
    } finally {
      await setScreen(ids.terrasse, { online: prev.online, mediaStatus: prev.mediaStatus });
    }
  });

  it("dernier contact il y a 45 jours : « il y a 45 jours » et bandeau « depuis 45 jours »", async () => {
    const prev = await getScreen(ids.terrasse);
    await setScreen(ids.terrasse, { lastSeenAt: new Date(Date.now() - 45 * 86_400_000 - 5_000) });
    try {
      await as("a");
      const html = await ecrans();
      expect(html).toContain("Dernier contact\u00a0: il y a 45 jours");
      expect(html).toContain("ne répond plus depuis 45 jours");
    } finally {
      await setScreen(ids.terrasse, { lastSeenAt: prev.lastSeenAt });
    }
  });
});

describe("affichage : noms piégés et volumes", () => {
  const nastyNames = [
    '<script>alert("x")</script>',
    '"><img src=x onerror=alert(1)>',
    "Écran 📺🍔 Terrasse 🇫🇷",
    "A".repeat(300),
  ];
  let extraIds: string[] = [];

  afterEach(async () => {
    if (extraIds.length) {
      await f.handle.db.delete(screens).where(inArray(screens.id, extraIds));
      extraIds = [];
    }
  });

  it("noms avec HTML : échappés partout (titre, aria-label, alt, alerte), aucune balise injectée", async () => {
    const rows = await f.handle.db
      .insert(screens)
      .values(nastyNames.map((name, i) => ({ clientId: f.ids.A, name, xiboDisplayId: 500 + i })))
      .returning();
    extraIds = rows.map((r) => r.id);
    // Une capture sur le 1er pour vérifier l'attribut alt.
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const p = "screenshots/00000009-4444-4444-8444-444444444444.png";
    await writeFile(path.join(storageDir, p), PNG_1X1);
    await f.handle.db.update(screens).set({ lastScreenshotPath: p, lastScreenshotAt: new Date() }).where(eq(screens.id, rows[1]!.id));
    await as("a");
    const raw = await ecransRaw();
    // (React ajoute son propre <script> pour les formulaires d'action : on cherche le nôtre.)
    expect(raw).not.toContain('<script>alert("x")');
    expect(raw).not.toContain("<img src=x");
    // Toute balise <img> est une vraie capture servie par notre route, aucune injectée par un nom.
    for (const m of raw.matchAll(/<img\b[^>]*>/g)) expect(m[0]).toMatch(/^<img src="\/ecrans\/[0-9a-f-]{36}\/capture\?v=\d+"/);
    expect(raw).toContain("&lt;script&gt;");
    // Dans les attributs : guillemets échappés (pas de sortie d'attribut).
    expect(raw).toContain('aria-label="Modifier l&#x27;écran &quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
    expect(raw).toContain('alt="Dernière capture de l&#x27;écran &quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
    // Emoji conservés tels quels.
    expect(raw).toContain("Écran 📺🍔 Terrasse 🇫🇷");
    // Nom très long sans espace : le titre peut se couper (min-w-0 + break-words).
    expect(raw).toMatch(/<h2 class="[^"]*\bmin-w-0\b[^"]*\bbreak-words\b[^"]*">A{300}<\/h2>/);
    // Page « Modifier » : titre échappé aussi.
    const page = await ecran(rows[0]!.id);
    expect(page).not.toContain('<script>alert("x")');
    expect(page).toContain("&lt;script&gt;");
  });

  it("nom très long sans espace dans le bandeau hors ligne : le texte peut se couper (pas de débordement sur téléphone)", async () => {
    const [row] = await f.handle.db
      .insert(screens)
      .values({ clientId: f.ids.A, name: "B".repeat(300), xiboDisplayId: 600 })
      .returning();
    extraIds = [row!.id];
    await as("a");
    const raw = await ecransRaw();
    // [Dév T05b, tour 2] Plus de role="alert" par bandeau (décision n° 8 du Chef :
    // une région « Alertes ») ; seul l'attribut role a été retiré du motif.
    const alert = raw.match(/<div data-testid="alerte-hors-ligne"[^>]*>(?:(?!<\/div>)[\s\S])*B{300}[\s\S]*?<\/div>/)?.[0];
    expect(alert).toBeDefined();
    // Un mot de 300 caractères sans coupure possible déborde de l'écran d'un téléphone.
    expect(alert).toMatch(/break-words|break-all|wrap-anywhere|overflow-wrap|min-w-0/);
  });

  it("1 écran : « 1 écran » au singulier ; 50 écrans : 50 cartes, compte juste, une alerte par écran hors ligne", async () => {
    await as("b");
    expect(await ecrans()).toContain("1 écran · 0 à jour · 1 hors ligne");
    const values = Array.from({ length: 49 }, (_, i) => ({ clientId: f.ids.B, name: `Écran ${i + 2}`, xiboDisplayId: 700 + i }));
    const rows = await f.handle.db.insert(screens).values(values).returning();
    extraIds = rows.map((r) => r.id);
    const html = await ecrans();
    expect(html).toContain("50 écrans · 0 à jour · 50 hors ligne");
    expect(html.match(/data-testid="carte-ecran"/g)).toHaveLength(50);
    expect(html.match(/data-testid="alerte-hors-ligne"/g)).toHaveLength(50);
    // Chaque bouton a un nom accessible distinct.
    const labels = [...html.matchAll(/aria-label="(Rafraîchir la capture de l'écran [^"]+)"/g)].map((m) => m[1]);
    expect(new Set(labels).size).toBe(50);
  });
});

describe("parcours complets contre le Xibo simulé", () => {
  it("écran qui passe hors ligne dans Xibo → synchro → bandeau ; revient → bandeau disparu", async () => {
    await as("a");
    expect(await ecrans()).not.toContain("L'écran « Vitrine » ne répond");
    mock.control({ type: "displayOffline", displayId: 1 });
    try {
      expect(await syncScreens(deps)).toMatchObject({ ok: true });
      const html = await ecrans();
      expect(html).toMatch(/L'écran « Vitrine » ne répond (plus depuis|pas)/);
      expect(html).toContain("2 hors ligne");
    } finally {
      mock.control({ type: "displayOnline", displayId: 1 });
    }
    expect(await syncScreens(deps)).toMatchObject({ ok: true });
    const back = await ecrans();
    expect(back).not.toContain("L'écran « Vitrine » ne répond");
  });

  it("Xibo en panne (500) pendant la synchro : la page s'affiche quand même avec le dernier état connu", async () => {
    mock.control({ type: "http", path: "/api/display", status: 500 });
    const r = await syncScreens(deps);
    expect(r).toMatchObject({ ok: false });
    await as("a");
    const html = await ecrans();
    expect(html).toContain("Mes écrans");
    expect(html).toContain("3 écrans");
  });

  it("worker arrêté depuis 15 min : la page bascule seule l'écran en « hors ligne » (seuil recalculé à l'affichage)", async () => {
    const vitrine = await getScreen(ids.vitrine);
    const { o } = await (async () => ({
      o: await loadScreensOverview(
        { userId: f.ids.userA, role: "client", clientId: f.ids.A },
        new Date(vitrine.lastSeenAt!.getTime() + 15 * 60_000),
        { data: createDataAccess(f.handle.db), offlineAfterMinutes: 10 },
      ),
    }))();
    expect(o.screens.find((s) => s.name === "Vitrine")).toMatchObject({ state: "offline", offlineFor: "15 min" });
  });

  it("capture avec token Xibo expiré pendant la tâche : renouvelé, image affichée et servie", async () => {
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
    mock.control({ type: "expireTokens" });
    expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
    const [job] = await allJobs();
    expect(job).toMatchObject({ status: "succeeded" });
    const row = await getScreen(ids.vitrine);
    const html = await ecrans();
    expect(html).toContain(`/ecrans/${ids.vitrine}/capture?v=${row.lastScreenshotAt!.getTime()}`);
    expect((await capture(ids.vitrine)).status).toBe(200);
  });

  it("nouvelle capture : le lien change (?v=) et l'ancien fichier est supprimé", async () => {
    await takeCapture(ids.vitrine, f.ids.A);
    const first = await getScreen(ids.vitrine);
    await new Promise((r) => setTimeout(r, 5));
    await takeCapture(ids.vitrine, f.ids.A);
    const second = await getScreen(ids.vitrine);
    expect(second.lastScreenshotPath).not.toBe(first.lastScreenshotPath);
    expect(second.lastScreenshotAt!.getTime()).toBeGreaterThan(first.lastScreenshotAt!.getTime());
    const { access } = await import("node:fs/promises");
    await expect(access(path.join(storageDir, first.lastScreenshotPath!))).rejects.toThrow();
    await as("a");
    const html = await ecrans();
    expect(html).toContain(`capture?v=${second.lastScreenshotAt!.getTime()}`);
    expect(html).not.toContain(`capture?v=${first.lastScreenshotAt!.getTime()}`);
  });
});
