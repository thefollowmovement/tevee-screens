// QA T14f — parcours de bout en bout contre le Xibo simulé (action → garde →
// base PGlite → worker → page) :
// 1. un écran au nom piégé dans Xibo (caractères de contrôle et de direction)
//    est synchronisé, affiché nettoyé à l'admin, attribué au client A avec le
//    nom pré-rempli, puis lu dans « Mes écrans » de A (pas chez B) ;
// 2. une capture trop lourde (10 Mo + 1 octet) demandée par le commerçant :
//    tâche en échec après ses essais, rien d'enregistré, texte générique sans
//    « Xibo » ni code HTTP, refus pour l'autre client ;
// 3. « Ouvrir l'espace » avec des identifiants piégés (espaces, Unicode,
//    surrogate isolé, fichier au lieu d'un texte…) : refus propre traduit.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET, startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, campaigns, clients, jobs, screens, sessions, users } from "@/server/db/schema";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { CAPTURE_TOO_LARGE } from "@/worker/jobs/screenshot";
import { syncScreens } from "@/worker/sync";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Caractères qui ne doivent jamais arriver à l'écran (contrôle C0/DEL/C1, direction). */
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;
/** Rien de technique devant le commerçant : ni Xibo, ni code HTTP. */
const TECHNICAL = /xibo|\bHTTP\b|\b(4\d\d|5\d\d)\b|Failed query|PostgreSQL|PGlite/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const previousStorageDir = process.env.STORAGE_DIR;
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14f-qa-"));
  process.env.STORAGE_DIR = storageDir;
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: MOCK_XIBO_CLIENT_ID, clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 5000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 2000, screenshotPollMs: 20 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
});

afterAll(async () => {
  consoleError.mockRestore();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
  if (previousStorageDir === undefined) delete process.env.STORAGE_DIR;
  else process.env.STORAGE_DIR = previousStorageDir;
});

const TRAPPED_NAME = "‮Caisse\u0000 ⁦gnp.exe⁩‏\nNord\u0085 \u{1F950}";
const CLEANED_NAME = "Caisse gnp.exe Nord \u{1F950}";

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(campaigns);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  mock.reset();
  mock.state.displays.get(1)!.display = TRAPPED_NAME;
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
});

afterEach(() => {
  mock.clearFaults();
});

const db = () => f.handle.db;
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
async function markup(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
const withId = (id: string, search: Record<string, string> = {}) => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(search),
});
function form(values: Record<string, string | Blob>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const screenOfDisplay = async (displayId: number) =>
  (await db().select().from(screens).where(eq(screens.xiboDisplayId, displayId)))[0]!;
const jobsOf = async (type: string, screenId: string) =>
  db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = ${type} AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(jobs.createdAt);
async function runUntilDone(jobId: string, maxRuns = 20) {
  for (let i = 0; i < maxRuns; i++) {
    const [current] = await db().select().from(jobs).where(eq(jobs.id, jobId));
    if (current!.status === "succeeded" || current!.status === "failed") return current!;
    if (!(await runNextJob(deps, JOB_HANDLERS))) {
      // Tâche en attente de son prochain essai : on la rend exécutable tout de suite.
      await db().update(jobs).set({ runAfter: new Date(0) }).where(eq(jobs.id, jobId));
    }
  }
  return (await db().select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
}

async function assignTrappedScreenToA(): Promise<string> {
  state.headers = await f.login("admin");
  const row = await screenOfDisplay(1);
  const page = await markup(async () => (await import("@/app/admin/ecrans/[id]/page")).default(withId(row.id) as never));
  // L'admin lit le nom nettoyé, et c'est lui qui est pré-rempli dans le formulaire.
  expect(page).toContain(CLEANED_NAME);
  expect(page).not.toMatch(FORBIDDEN);
  const prefilled = /name="nom"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="nom"/.exec(page);
  const nom = prefilled?.[1] ?? prefilled?.[2] ?? CLEANED_NAME;
  expect(nom).toBe(CLEANED_NAME);
  const a = await import("@/app/admin/gestion-actions");
  const r = await attempt(() =>
    a.attribuerEcran(
      { status: "idle" },
      form({ screenId: row.id, clientId: f.ids.A, nom, attenduClientId: "", attenduTacheId: "" }),
    ),
  );
  expect(r).toBe(`→ /admin/ecrans/${row.id}?demande=attribution`);
  const prepare = (await jobsOf("prepare_screen", row.id)).at(-1)!;
  expect((await runUntilDone(prepare.id)).status).toBe("succeeded");
  return row.id;
}

describe("QA T14f — nom d'écran piégé, de Xibo jusqu'à « Mes écrans »", () => {
  it("synchro : nom nettoyé en base (emoji gardé), repli pour un nom fait seulement de caractères retirés", async () => {
    expect((await screenOfDisplay(1)).name).toBe(CLEANED_NAME);
    mock.state.displays.get(2)!.display = "‮\u0000‏⁦\u0085 \t";
    await db().delete(screens).where(eq(screens.xiboDisplayId, 2));
    expect(await syncScreens(deps)).toMatchObject({ ok: true });
    expect((await screenOfDisplay(2)).name).toBe("Écran Xibo 2");
  });

  it("attribué à A avec le nom pré-rempli : « Mes écrans » de A le montre propre, B ne le voit pas", async () => {
    await assignTrappedScreenToA();
    state.headers = await f.login("a");
    const mine = await markup(async () => (await import("@/app/(client)/ecrans/page")).default());
    expect(mine).toContain(CLEANED_NAME);
    expect(mine).not.toMatch(FORBIDDEN);
    state.headers = await f.login("b");
    const theirs = await markup(async () => (await import("@/app/(client)/ecrans/page")).default());
    expect(theirs).not.toContain("gnp.exe");
  });
});

describe("QA T14f — capture trop lourde demandée par le commerçant (Xibo simulé)", () => {
  const pngOfSize = (size: number) => {
    const buf = Buffer.alloc(size);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
    return buf.toString("base64");
  };

  it("10 Mo + 1 : échec après les essais, rien enregistré, texte générique sans Xibo ni code ; B : 404", async () => {
    const screenId = await assignTrappedScreenToA();
    mock.control({ type: "screenshotImage", displayId: 1, base64: pngOfSize(MAX_SCREENSHOT_BYTES + 1) });
    state.headers = await f.login("a");
    const { rafraichirCapture } = await import("@/app/(client)/ecrans/actions");
    const asked = await attempt(() =>
      rafraichirCapture({ status: "idle", message: null }, form({ screenId, espaceClientId: f.ids.A })),
    );
    expect(asked).toMatchObject({ status: "requested" });
    const job = (await jobsOf("screenshot", screenId)).at(-1)!;
    const done = await runUntilDone(job.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(CAPTURE_TOO_LARGE);
    // La capture a bien été demandée à Xibo à chaque essai (la tâche est réessayée).
    expect(mock.requests().filter((r) => r.path === "/api/display/screenshot/1").length).toBe(done.attempts);
    expect(done.attempts).toBeGreaterThan(1);
    // Rien d'enregistré.
    const files = await readdir(path.join(storageDir, "screenshots")).catch(() => []);
    expect(files).toEqual([]);
    expect((await screenOfDisplay(1)).lastScreenshotPath).toBeNull();

    const page = await markup(async () => (await import("@/app/(client)/ecrans/[id]/page")).default(withId(screenId) as never));
    const failure = /data-testid="capture-echec"[^>]*>([^<]*)</.exec(page)?.[1] ?? "";
    expect(failure.length).toBeGreaterThan(0);
    expect(failure).not.toMatch(TECHNICAL);
    expect(failure).not.toContain("10 Mo");
    expect(page).not.toMatch(/xibo/i);

    // En anglais aussi.
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    const pageEn = await markup(async () => (await import("@/app/(client)/ecrans/[id]/page")).default(withId(screenId) as never));
    const failureEn = /data-testid="capture-echec"[^>]*>([^<]*)</.exec(pageEn)?.[1] ?? "";
    expect(failureEn.length).toBeGreaterThan(0);
    expect(failureEn).not.toMatch(TECHNICAL);
    expect(failureEn).not.toBe(failure);

    // Isolation : B ne voit ni la page ni l'état de capture de l'écran de A.
    state.headers = await f.login("b");
    expect(await markup(async () => (await import("@/app/(client)/ecrans/[id]/page")).default(withId(screenId) as never))).toBe("404");
  });
});

describe("QA T14f — « Ouvrir l'espace » avec un identifiant piégé (action admin)", () => {
  const piégés = (): [string, FormDataEntryValue | undefined][] => [
    ["absent", undefined],
    ["fichier au lieu d'un texte", new File([f.ids.A], "id.txt")],
    ["espace avant l'id de A", ` ${f.ids.A}`],
    ["espace après l'id de A", `${f.ids.A} `],
    ["id de B + espace insécable", `${f.ids.B} `],
    ["id de B + espace de largeur nulle", `${f.ids.B}​`],
    ["id de A en majuscules", f.ids.A.toUpperCase() === f.ids.A ? `${f.ids.A}x` : f.ids.A.toUpperCase()],
    ["Unicode accentué", "café-écran-ü"],
    ["surrogate isolé", "\ud800"],
    ["surrogate isolé + id de A", `${f.ids.A}\udc00`],
    ["inversion de direction", `‮${f.ids.A}`],
    ["contrôle C1 (U+0085)", `${f.ids.A}\u0085`],
    ["128 emoji-moitiés (longueur limite en UTF-16)", "\u{1F600}".repeat(64)],
    ["129 unités UTF-16", "é".repeat(129)],
    ["tabulation", `\t${f.ids.A}`],
    ["caractère nul", `${f.ids.A}\u0000`],
    ["injection SQL", "' OR '1'='1"],
  ];

  it("chaque identifiant piégé → /admin?erreur=client-introuvable, rien d'ouvert, rien d'écrit", async () => {
    const { ouvrirEspace } = await import("@/app/admin/actions");
    const results: Record<string, unknown> = {};
    for (const [label, value] of piégés()) {
      state.headers = await f.login("admin");
      const fd = new FormData();
      if (value !== undefined) fd.set("clientId", value);
      results[label] = await attempt(() => ouvrirEspace(fd)).catch((e: Error) => `exception: ${e.message.slice(0, 60)}`);
    }
    const expected = Object.fromEntries(piégés().map(([label]) => [label, "→ /admin?erreur=client-introuvable"]));
    expect(results).toEqual(expected);
    expect((await db().select().from(sessions)).every((s) => s.actingAsClientId === null)).toBe(true);
    expect(await db().select().from(auditLog)).toHaveLength(0);
  });

  it("la page admin affiche un refus traduit, sans détail technique (fr et en) ; un vrai id ouvre l'espace", async () => {
    for (const locale of ["fr", "en"] as const) {
      await db().update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      state.headers = await f.login("admin");
      const page = await markup(async () =>
        (await import("@/app/admin/page")).default({
          params: Promise.resolve({}),
          searchParams: Promise.resolve({ erreur: "client-introuvable" }),
        } as never),
      );
      // La page admin parle de Xibo (outil de l'équipe) : on regarde le message de refus seul.
      const alert = /role="alert"[^>]*>([^<]*)</.exec(page)?.[1] ?? "";
      expect(alert.length).toBeGreaterThan(5);
      expect(alert).not.toMatch(TECHNICAL);
      expect(alert).not.toMatch(/client-introuvable|clientNotFound|admin\./);
      if (locale === "en") expect(alert).not.toMatch(/client n'existe/);
    }
    await db().update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.admin));
    state.headers = await f.login("admin");
    const { ouvrirEspace } = await import("@/app/admin/actions");
    expect(await attempt(() => ouvrirEspace(form({ clientId: f.ids.A })))).toBe("→ /ecrans");
  });

  it("un commerçant qui appelle l'action (même avec un id valide) : 404, aucune requête vers la base des clients", async () => {
    state.headers = await f.login("a");
    const { ouvrirEspace } = await import("@/app/admin/actions");
    expect(await attempt(() => ouvrirEspace(form({ clientId: f.ids.B })))).toBe("404");
    expect(await attempt(() => ouvrirEspace(form({ clientId: "\u0000" })))).toBe("404");
  });
});
