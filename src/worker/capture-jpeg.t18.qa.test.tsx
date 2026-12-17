// QA T18 : parcours du commerçant de bout en bout contre le Xibo simulé, qui
// répond comme le vrai Xibo 4.5.6 (PUT requestscreenshot → `[]`, image JPEG) :
// clic « Rafraîchir la capture » (action serveur) → worker → image servie par
// `/ecrans/[id]/capture` en image/jpeg au bon client seulement ; puis délai
// dépassé (`screenShotRequested` reste à 1) → message clair sur la page.
// Même montage que `src/app/ecrans-tour2.qa.test.tsx` (seuls next/headers et
// next/navigation sont simulés). Placé dans src/worker : les tests de src/app
// n'ont pas le droit d'importer le Xibo simulé (frontières d'import).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET, startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, screens, sessions } from "@/server/db/schema";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { syncScreens } from "@/worker/sync";

/** Réponse de l'action « Rafraîchir la capture » (forme de `CaptureState`). */
type CaptureState = { status: string; message: string | null };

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

/** Vrai JPEG 16×8 (ffmpeg, mjpeg). */
const JPEG_B64 =
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dICAiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/xABMAAEBAAAAAAAAAAAAAAAAAAAAAwEBAQAAAAAAAAAAAAAAAAAAAgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCwBKu//9k=";
const JPEG = Buffer.from(JPEG_B64, "base64");

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const ids = { vitrine: "", ecranB: "" };
const previousStorageDir = process.env.STORAGE_DIR;
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 20 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-capture-jpeg-qa-"));
  process.env.STORAGE_DIR = storageDir;
  const { db } = f.handle;
  const insert = async (clientId: string, name: string, xiboDisplayId: number) =>
    (await db.insert(screens).values({ clientId, name, xiboDisplayId }).returning())[0]!.id;
  ids.vitrine = await insert(f.ids.A, "Vitrine", 1); // en ligne dans le Xibo simulé
  ids.ecranB = await insert(f.ids.B, "Four à pain", 3);

  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 300, screenshotPollMs: 20 },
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

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function capture(id: string) {
  const { GET } = await import("@/app/(client)/ecrans/[id]/capture/route");
  return GET(new Request(`http://localhost/ecrans/${id}/capture`), { params: Promise.resolve({ id }) });
}
async function rafraichir(screenId: string, espaceClientId: string): Promise<CaptureState | string> {
  const { rafraichirCapture } = await import("@/app/(client)/ecrans/actions");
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
async function pageEcrans(): Promise<string> {
  const { default: Page } = await import("@/app/(client)/ecrans/page");
  try {
    const html = renderToStaticMarkup((await Page()) as ReactElement);
    return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const allJobs = () => f.handle.db.select().from(jobs);
const getScreen = async (id: string) => (await f.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const puts = () => mock.requests().filter((r) => r.method === "PUT" && r.path.startsWith("/api/display/requestscreenshot/"));

async function runAll(max = 6) {
  for (let i = 0; i < max; i++) {
    const [job] = await allJobs();
    if (!job || job.status === "succeeded" || job.status === "failed") return job;
    await f.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, job.id));
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return (await allJobs())[0];
}

describe("QA T18 — parcours « Rafraîchir la capture » avec le format du vrai Xibo", () => {
  it("gérant A : clic → [] → image JPEG servie en image/jpeg ; B, anonyme et admin dans l'espace de B : 404", async () => {
    mock.control({ type: "screenshotImage", displayId: 1, base64: JPEG_B64 });
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
    expect(await runAll()).toMatchObject({ status: "succeeded", error: null });
    expect((await getScreen(ids.vitrine)).lastScreenshotPath).toMatch(/\.jpg$/);

    const r = await capture(ids.vitrine);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("image/jpeg");
    expect(r.headers.get("Content-Length")).toBe(String(JPEG.length));
    expect(Buffer.from(await r.arrayBuffer()).equals(JPEG)).toBe(true);
    expect(await pageEcrans()).toContain(`capture?v=${(await getScreen(ids.vitrine)).lastScreenshotAt!.getTime()}`);

    await as("b");
    expect((await capture(ids.vitrine)).status).toBe(404);
    await as("anonyme");
    expect((await capture(ids.vitrine)).status).toBe(404);
    await asAdminIn(f.ids.B);
    expect((await capture(ids.vitrine)).status).toBe(404);
    await asAdminIn(f.ids.A);
    expect((await capture(ids.vitrine)).headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("gérant B : demander la capture de l'écran de A est refusé, aucune demande ne part vers Xibo", async () => {
    await as("b");
    const avant = puts().length;
    // Espace de B (le sien) : la garde doit refuser l'écran de A.
    const answer = await rafraichir(ids.vitrine, f.ids.B);
    expect(answer).not.toMatchObject({ status: "requested" });
    expect(answer).toMatchObject({ status: "error" });
    await runAll();
    expect(await allJobs()).toHaveLength(0);
    expect(puts().length).toBe(avant);
  });

  it("[] puis l'image n'arrive jamais : la page affiche le message du délai, l'ancienne image reste, aucun « réussi »", async () => {
    mock.control({ type: "screenshotImage", displayId: 1, base64: JPEG_B64 });
    await as("a");
    await rafraichir(ids.vitrine, f.ids.A);
    expect((await runAll())?.status).toBe("succeeded");
    const avant = await getScreen(ids.vitrine);
    await f.handle.db.delete(jobs);

    mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", status: 200, body: "[]", contentType: "application/json" });
    mock.state.displays.get(1)!.screenShotRequested = 1;
    try {
      expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
      const done = await runAll();
      expect(done?.status).toBe("failed");
    } finally {
      mock.clearFaults();
      mock.state.displays.get(1)!.screenShotRequested = 0;
    }
    const apres = await getScreen(ids.vitrine);
    expect(apres.lastScreenshotPath).toBe(avant.lastScreenshotPath);
    expect(apres.lastScreenshotAt?.getTime()).toBe(avant.lastScreenshotAt?.getTime());
    const html = await pageEcrans();
    expect(html).toContain("l'écran n'a pas envoyé son image à temps");
    expect(html).not.toMatch(/xibo|screenShotRequested|requestscreenshot/i);
    expect((await capture(ids.vitrine)).headers.get("Content-Type")).toBe("image/jpeg");
  });
});
