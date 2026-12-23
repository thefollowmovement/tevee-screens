// T16c1 — tests QA : parcours de l'équipe Tevee EN ANGLAIS contre le Xibo
// simulé, de bout en bout (action serveur → garde → base PGlite → worker →
// Xibo simulé → page admin) : attribution et préparation d'un écran (étapes
// réelles écrites par le worker relues en anglais), préparation en échec
// (Xibo répond 500) puis relance, retrait, revérification sans écart, avec un
// écart (mise en page supprimée dans Xibo) et avec Xibo injoignable / jeton
// expiré. Aucune phrase française hors noms saisis et détail technique.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { adminEn } from "@/i18n/admin/en";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, campaigns, clients, jobs, screens, sessions, users } from "@/server/db/schema";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";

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

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const screenOf: Record<number, string> = {};
/** Nom saisi avec des caractères spéciaux (gardé tel quel). */
const NAME = "Vitrine « été » & $& {name}";
/** Noms des écrans dans le Xibo simulé (données de Xibo, jamais traduites). */
const XIBO_NAMES = ["Écran démo 1 (en ligne)", "Écran démo 2 (hors ligne)", "Écran démo 3 (téléchargement)"];
/** Ancien nom neutre français d'un écran retiré (défaut corrigé au tour 2 de T16c1, voir le test « écran retiré par un admin en anglais… » plus bas). */
const NEUTRAL_NAME = /Écran non attribué n° \d+/;
const withoutNeutralName = (page: string) => page.replace(new RegExp(NEUTRAL_NAME.source, "g"), " ");

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16c1-qa-xibo-"));
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
});

afterAll(async () => {
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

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
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
  await db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
});

afterEach(async () => {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
});

// --- Outils -------------------------------------------------------------------

const db = () => f.handle.db;

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** Texte visible (balises retirées, espaces insécables → espaces). */
async function text(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(
    renderToStaticMarkup(result as ReactElement)
      .replace(/<\/?(time|a|strong|span|code)\b[^>]*>/g, "")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[  ]/g, " ")
    .replace(/\s+/g, " ");
}
function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const idle = { status: "idle" } as const;
const withId = (id: string, search: Record<string, string> = {}) => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(search),
});
const screenPage = async (id: string, search: Record<string, string> = {}) =>
  text(async () => (await import("@/app/admin/ecrans/[id]/page")).default(withId(id, search) as never));
const driftsPage = async () => text(async () => (await import("@/app/admin/ecarts/page")).default());
const overviewPage = async () =>
  text(async () =>
    (await import("@/app/admin/page")).default({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never),
  );

const jobsOf = async (type: string, screenId: string) =>
  db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = ${type} AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(jobs.createdAt);
async function latestJob(type: string, screenId: string) {
  return (await jobsOf(type, screenId)).at(-1)!;
}
async function runUntilDone(jobId: string, maxRuns = 20) {
  for (let i = 0; i < maxRuns; i++) {
    const [current] = await db().select().from(jobs).where(eq(jobs.id, jobId));
    if (current!.status === "succeeded" || current!.status === "failed") return current!;
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return (await db().select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
}
async function screenForm(screenId: string) {
  const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
  const latest = (await jobsOf("prepare_screen", screenId)).at(-1);
  return form({ screenId, attenduClientId: row!.clientId ?? "", attenduTacheId: latest?.id ?? "" });
}
async function inject(fault: Record<string, unknown>) {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(fault) });
  expect(r.ok).toBe(true);
}

/** Même normalisation des espaces que `text()`, pour que les textes autorisés correspondent à la page. */
const normalizeSpaces = (s: string) => s.replace(/[\u00a0\u202f]/g, " ").replace(/\s+/g, " ");
/** Aucune lettre ni guillemet français, hors noms saisis et textes bruts autorisés. */
function expectNoFrench(page: string, allowed: string[] = []) {
  let rest = page;
  for (const raw of [NAME, "Gérant A", "Gérant B", "Français", ...XIBO_NAMES, ...allowed].sort((a, b) => b.length - a.length)) {
    rest = rest.split(normalizeSpaces(raw)).join(" ");
  }
  expect(rest.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [], rest.slice(0, 400)).toEqual([]);
  expect(rest).not.toMatch(/\b(Écran|Aucun|Aucune|heure de Paris|Préparation|Vérification|Revérifié|Tâche)\b/);
}

// --- Parcours ---------------------------------------------------------------------

describe("T16c1 QA : parcours admin en anglais contre le Xibo simulé", () => {
  it("attribuer puis préparer un écran : demande, étapes réelles du worker en anglais, écran prêt", async () => {
    const a = await import("@/app/admin/gestion-actions");
    const screenId = screenOf[1]!;
    const sent = await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: NAME, attenduClientId: "", attenduTacheId: "" })),
    );
    expect(sent).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    const before = await screenPage(screenId, { demande: "attribution" });
    expect(before).toContain(adminEn["admin.screen.request.attribution"]);
    expect(before).toContain("Setup in progress");
    expectNoFrench(before);

    const job = await runUntilDone((await latestJob("prepare_screen", screenId)).id);
    expect(job.status).toBe("succeeded");
    const ready = await screenPage(screenId, { demande: "attribution" });
    expect(ready).toContain("Screen ready");
    // Bandeau « … lancé » plus jamais à côté de « Écran prêt ».
    expect(ready).not.toContain(adminEn["admin.screen.request.attribution"]);
    for (const step of job.steps) {
      const key = `admin.prepare.step.${step.key}` as keyof typeof adminEn;
      const skipped = step.status === "skipped";
      if (!skipped) expect(ready, step.key).toContain(`${adminEn[key]} — ${adminEn[`admin.prepare.stepStatus.${step.status}`]}`);
    }
    expect(ready).toContain(`Assigned to Le Comptoir`);
    expectNoFrench(ready);
  });

  it("préparation en échec (Xibo répond 500), puis relance : messages en anglais, erreur brute seulement dans le détail", async () => {
    const a = await import("@/app/admin/gestion-actions");
    const screenId = screenOf[2]!;
    await inject({ type: "http", path: "/api/playlist", method: "POST", status: 500 });
    await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: "Comptoir", attenduClientId: "", attenduTacheId: "" })),
    );
    const failed = await runUntilDone((await latestJob("prepare_screen", screenId)).id);
    expect(failed.status).toBe("failed");
    const page = await screenPage(screenId);
    expect(page).toContain("Setup failed");
    expect(page).toContain(adminEn["admin.prepare.seeTechnical"]);
    expect(page).toContain("Try again");
    expectNoFrench(page, [failed.error ?? ""]);

    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    expect(await attempt(async () => a.relancerPreparation(idle, await screenForm(screenId)))).toBe(
      `→ /admin/ecrans/${screenId}?demande=relance`,
    );
    const retried = await screenPage(screenId, { demande: "relance" });
    expect(retried).toContain(adminEn["admin.screen.request.relance"]);
    expectNoFrench(retried);
    const done = await runUntilDone((await latestJob("prepare_screen", screenId)).id);
    expect(done.status).toBe("succeeded");
    expect(await screenPage(screenId)).toContain("Screen ready");
  });

  it("retrait : nettoyage dans Xibo, étapes (dont « sautées ») en anglais", async () => {
    const a = await import("@/app/admin/gestion-actions");
    const screenId = screenOf[3]!;
    await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: "Terrasse", attenduClientId: "", attenduTacheId: "" })),
    );
    expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");
    expect(await attempt(async () => a.retirerEcran(idle, await screenForm(screenId)))).toBe(
      `→ /admin/ecrans/${screenId}?demande=retrait`,
    );
    const removing = await screenPage(screenId, { demande: "retrait" });
    expect(removing).toContain("Removal in progress");
    expect(removing).toContain(adminEn["admin.screen.request.retrait"]);
    // Ancien nom neutre français mis à part ici : son absence côté anglais est
    // vérifiée par le test « écran retiré par un admin en anglais… » ci-dessous.
    expectNoFrench(withoutNeutralName(removing));
    const release = await runUntilDone((await latestJob("prepare_screen", screenId)).id);
    expect(release.status).toBe("succeeded");
    const page = await screenPage(screenId);
    expect(page).toContain("Screen removed and cleaned up");
    expect(page).toContain("Unassigned");
    for (const step of release.steps) {
      if (step.status === "skipped") continue;
      const key = `admin.prepare.releaseStep.${step.key}` as keyof typeof adminEn;
      expect(page, step.key).toContain(`${adminEn[key]} — ${adminEn[`admin.prepare.stepStatus.${step.status}`]}`);
    }
    expectNoFrench(withoutNeutralName(page));
  });

  // DÉFAUT CORRIGÉ au tour 2 (T16c1, critère 1 « jamais de phrase française côté anglais ») :
  // au retrait, l'application renomme l'écran « Écran non attribué n° 3 »
  // (`unassignedScreenName`, src/server/auth/repositories/screens.ts), texte
  // français écrit en base puis affiché tel quel à l'admin réglé en English :
  // titre de la page de l'écran, liste « New screens detected » de la vue
  // d'ensemble, nom proposé dans « Name shown to the client » et étiquettes
  // lues (« Assign and prepare the screen: Écran non attribué n° 3 »).
  // Attendu en anglais : un nom neutre anglais (ex. « Unassigned screen #3 »).
  it("écran retiré par un admin en anglais : son nom neutre n'est pas une phrase française", async () => {
    const a = await import("@/app/admin/gestion-actions");
    const screenId = screenOf[3]!;
    await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: "Terrasse", attenduClientId: "", attenduTacheId: "" })),
    );
    expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");
    await attempt(async () => a.retirerEcran(idle, await screenForm(screenId)));
    expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");
    const page = await screenPage(screenId);
    const overview = await overviewPage();
    expect(overview).toContain("New screens detected");
    for (const html of [page, overview]) {
      expect(html).not.toMatch(NEUTRAL_NAME);
      expectNoFrench(html);
    }
    // Nom neutre anglais sur la page de l'écran et dans « New screens detected » (tour 2).
    expect(page).toMatch(/Unassigned screen #\d+/);
    expect(overview).toMatch(/Unassigned screen #\d+/);
  });

  it("revérification : aucun écart, puis un écart (mise en page supprimée dans Xibo), puis Xibo injoignable et jeton expiré", async () => {
    const a = await import("@/app/admin/gestion-actions");
    const screenId = screenOf[1]!;
    await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: NAME, attenduClientId: "", attenduTacheId: "" })),
    );
    expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");

    const recheck = async () => {
      expect(await a.reverifierEcran(idle, form({ screenId }))).toEqual({ status: "idle" });
      return runUntilDone((await latestJob("reconcile", screenId)).id);
    };
    // 1. Aucun écart.
    expect((await recheck()).status).toBe("succeeded");
    let drifts = await driftsPage();
    expect(drifts).toMatch(/Checked again at \d{1,2}:\d\d [AP]M: no differences\./);
    expectNoFrench(drifts);

    // 2. Mise en page plein écran supprimée dans Xibo.
    const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
    mock.state.layouts.delete(row!.xiboLayoutId!);
    expect((await recheck()).status).toBe("succeeded");
    drifts = await driftsPage();
    expect(drifts).toContain(adminEn["admin.drift.layout_missing"]);
    expect(drifts).toMatch(/Checked again at \d{1,2}:\d\d [AP]M: \d+ differences? still there\./);
    expect(drifts).toContain("Check again");
    const driftAlerts = await db().select().from(alerts).where(eq(alerts.type, "reconcile_drift"));
    expectNoFrench(drifts, driftAlerts.map((d) => d.message));
    const overview = await overviewPage();
    expect(overview).toMatch(/Difference with Xibo( · critical)? · Tevee team only — Le Comptoir/);
    expectNoFrench(overview, driftAlerts.map((d) => d.message));

    // 3. Xibo injoignable (réseau coupé sur toute l'API) : échec annoncé en anglais.
    await inject({ type: "http", path: "/api/*", network: true });
    const down = await recheck();
    expect(down.status).toBe("failed");
    drifts = await driftsPage();
    expect(drifts).toContain(adminEn["admin.check.xiboFailed"]);
    expectNoFrench(drifts, driftAlerts.map((d) => d.message));
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });

    // 4. Jeton expiré : le client Xibo en reprend un, la vérification aboutit.
    await inject({ type: "expireTokens" });
    expect((await recheck()).status).toBe("succeeded");
    drifts = await driftsPage();
    expect(drifts).toMatch(/Checked again at \d{1,2}:\d\d [AP]M: \d+ differences? still there\./);
  });
});
