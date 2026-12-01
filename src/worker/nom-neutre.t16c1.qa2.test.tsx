// T16c1 — tests QA tour 2 : nom neutre d'un écran retiré (« Écran non
// attribué n° N », enregistré en français) traduit à l'affichage pour un admin
// réglé en English, seulement quand l'écran n'a pas de client et que son nom
// est exactement le nom neutre. Parcours de bout en bout contre le Xibo
// simulé (action → garde → base PGlite → worker → page admin) : retrait puis
// réattribution, nom saisi identique au nom neutre, admin français inchangé,
// alertes et écarts, vue commerçant non concernée, isolation.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { unassignedScreenName } from "@/server/auth";
import { adminScreenName } from "@/server/admin/format";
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

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16c1-qa2-xibo-"));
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
/** Balisage brut (pour les attributs : valeur pré-remplie, étiquettes lues). */
async function markup(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement)).replace(/[\u00a0\u202f]/g, " ");
}
const screenHtml = async (id: string) =>
  markup(async () => (await import("@/app/admin/ecrans/[id]/page")).default(withId(id) as never));
const overviewHtml = async () =>
  markup(async () =>
    (await import("@/app/admin/page")).default({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never),
  );
const merchantScreens = async () => text(async () => (await import("@/app/(client)/ecrans/page")).default());

const FR_NEUTRAL = (n: number) => `Écran non attribué n° ${n}`;
const EN_NEUTRAL = (n: number) => `Unassigned screen #${n}`;

async function adminLocale(locale: "fr" | "en") {
  await db().update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
}
async function assign(screenId: string, clientId: string, nom: string) {
  const a = await import("@/app/admin/gestion-actions");
  const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
  const latest = (await jobsOf("prepare_screen", screenId)).at(-1);
  const r = await attempt(() =>
    a.attribuerEcran(
      idle,
      form({ screenId, clientId, nom, attenduClientId: row!.clientId ?? "", attenduTacheId: latest?.id ?? "" }),
    ),
  );
  expect(r).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
  expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");
}
async function release(screenId: string) {
  const a = await import("@/app/admin/gestion-actions");
  expect(await attempt(async () => a.retirerEcran(idle, await screenForm(screenId)))).toBe(
    `→ /admin/ecrans/${screenId}?demande=retrait`,
  );
  expect((await runUntilDone((await latestJob("prepare_screen", screenId)).id)).status).toBe("succeeded");
}
const nameInDb = async (screenId: string) =>
  (await db().select({ name: screens.name }).from(screens).where(eq(screens.id, screenId)))[0]!.name;

describe("T16c1 QA tour 2 : nom neutre, fonction d'affichage", () => {
  it("nom enregistré : octet pour octet celui d'avant T16c1 (espaces ordinaires), pour 0, petits et grands numéros", () => {
    for (const n of [0, 1, 3, 10, 999_999, 2_147_483_647]) {
      expect(unassignedScreenName(n)).toBe(FR_NEUTRAL(n));
      expect(unassignedScreenName(n)).not.toMatch(/[\u00a0\u202f]/);
      const released = { name: unassignedScreenName(n), clientId: null, xiboDisplayId: n };
      expect(adminScreenName("en", released)).toBe(EN_NEUTRAL(n));
      expect(adminScreenName("fr", released)).toBe(FR_NEUTRAL(n));
    }
    // Grand numéro : pas de séparateur de milliers (« 2,147,483,647 ») dans aucune langue.
    expect(adminScreenName("en", { name: FR_NEUTRAL(1234567), clientId: null, xiboDisplayId: 1234567 })).toBe(
      "Unassigned screen #1234567",
    );
  });

  it("presque le nom neutre (espaces, casse, insécable, numéro collé, autre numéro) : jamais traduit", () => {
    const base = { clientId: null, xiboDisplayId: 3 };
    for (const name of [
      " Écran non attribué n° 3",
      "Écran non attribué n° 3 ",
      "écran non attribué n° 3",
      "Écran non attribué n°\u00a03",
      "Écran\u202fnon attribué n° 3",
      "Écran non attribué n°3",
      "Écran non attribué n° 03",
      "Écran non attribué n° 30",
      "Ecran non attribue n° 3",
      "Unassigned screen #3",
      "",
    ]) {
      expect(adminScreenName("en", { ...base, name }), JSON.stringify(name)).toBe(name);
      expect(adminScreenName("fr", { ...base, name }), JSON.stringify(name)).toBe(name);
    }
  });
});

describe("T16c1 QA tour 2 : nom neutre de bout en bout contre le Xibo simulé", () => {
  it("retiré puis réattribué avec un nom saisi : nom anglais tant qu'il est libre, puis le nom saisi tel quel partout", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, "Terrasse");
    await release(screenId);
    expect(await nameInDb(screenId)).toBe(FR_NEUTRAL(3));
    let page = await screenHtml(screenId);
    expect(page).toContain(`>${EN_NEUTRAL(3)}</h1>`);
    expect(page).toContain(`value="${EN_NEUTRAL(3)}"`);
    expect(page).not.toContain(FR_NEUTRAL(3));
    const overview = await overviewHtml();
    expect(overview).toContain(`“${EN_NEUTRAL(3)}”`);
    expect(overview).toContain(`aria-label="Assign and prepare the screen: ${EN_NEUTRAL(3)}"`);
    expect(overview).not.toContain(FR_NEUTRAL(3));

    // Réattribué à un autre client avec un nom saisi : affiché tel quel, jamais « Unassigned ».
    await assign(screenId, f.ids.B, "Bar du fond « été »");
    expect(await nameInDb(screenId)).toBe("Bar du fond « été »");
    page = await screenHtml(screenId);
    expect(page).toContain(">Bar du fond « été »</h1>");
    expect(page).not.toContain("Unassigned screen");
    expect(await overviewHtml()).not.toContain(EN_NEUTRAL(3));
    await adminLocale("fr");
    expect(await screenHtml(screenId)).toContain(">Bar du fond « été »</h1>");
    // Commerçant B : le nom saisi.
    state.headers = await f.login("b");
    const merchant = await merchantScreens();
    expect(merchant).toContain("Bar du fond « été »");
    expect(merchant).not.toMatch(/Unassigned screen|Écran non attribué/);
  });

  it("admin anglais qui garde le nom pré-rempli : « Unassigned screen #3 » enregistré, montré tel quel (aussi à l'admin français)", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, "Terrasse");
    await release(screenId);
    await assign(screenId, f.ids.A, EN_NEUTRAL(3));
    expect(await nameInDb(screenId)).toBe(EN_NEUTRAL(3));
    expect(await screenHtml(screenId)).toContain(`>${EN_NEUTRAL(3)}</h1>`);
    await adminLocale("fr");
    expect(await screenHtml(screenId)).toContain(`>${EN_NEUTRAL(3)}</h1>`);
    // Retiré de nouveau : nom neutre français en base, de nouveau traduit pour l'admin anglais.
    await release(screenId);
    expect(await nameInDb(screenId)).toBe(FR_NEUTRAL(3));
    expect(await screenHtml(screenId)).toContain(`>${FR_NEUTRAL(3)}</h1>`);
    await adminLocale("en");
    expect(await screenHtml(screenId)).toContain(`>${EN_NEUTRAL(3)}</h1>`);
  });

  it("écran d'un client nommé exactement « Écran non attribué n° 3 » (ou un autre numéro) : jamais traduit tant qu'il est attribué", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, FR_NEUTRAL(3));
    expect(await nameInDb(screenId)).toBe(FR_NEUTRAL(3));
    let page = await screenHtml(screenId);
    expect(page).toContain(`>${FR_NEUTRAL(3)}</h1>`);
    expect(page).not.toContain("Unassigned screen");
    // Écran attribué : absent de « New screens detected ».
    expect(await overviewHtml()).not.toMatch(/Unassigned screen|Écran non attribué/);
    // Fiche du client côté admin : nom saisi tel quel.
    const client = await markup(async () =>
      (await import("@/app/admin/clients/[id]/page")).default(withId(f.ids.A) as never),
    );
    expect(client).toContain(FR_NEUTRAL(3));
    expect(client).not.toContain(EN_NEUTRAL(3));
    // Commerçant A (réglé en anglais) : son nom, tel quel.
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    const merchant = await merchantScreens();
    expect(merchant).toContain(FR_NEUTRAL(3));
    expect(merchant).not.toContain("Unassigned screen");

    // Nom neutre d'un autre numéro, écran attribué.
    state.headers = await f.login("admin");
    await assign(screenId, f.ids.A, FR_NEUTRAL(1));
    page = await screenHtml(screenId);
    expect(page).toContain(`>${FR_NEUTRAL(1)}</h1>`);
    expect(page).not.toContain("Unassigned screen");

    // Retiré : le nom donné disparaît, nom neutre traduit.
    await release(screenId);
    expect(await nameInDb(screenId)).toBe(FR_NEUTRAL(3));
    expect(await screenHtml(screenId)).toContain(`>${EN_NEUTRAL(3)}</h1>`);
  });

  it("admin français : nom neutre strictement inchangé (titre, liste, nom proposé, étiquette lue)", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, "Terrasse");
    await release(screenId);
    await adminLocale("fr");
    const page = await screenHtml(screenId);
    expect(page).toContain(`>${FR_NEUTRAL(3)}</h1>`);
    expect(page).toContain(`value="${FR_NEUTRAL(3)}"`);
    const overview = await overviewHtml();
    expect(overview).toContain(`« ${FR_NEUTRAL(3)} »`);
    expect(overview).toContain(`value="${FR_NEUTRAL(3)}"`);
    for (const html of [page, overview]) expect(html).not.toMatch(/Unassigned screen|Assign and prepare/);
  });

  it("alertes et écarts d'un écran retiré : nom neutre anglais pour l'admin anglais, français pour l'admin français", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, "Terrasse");
    await release(screenId);
    await db().insert(alerts).values([
      { clientId: f.ids.A, type: "screen_offline", level: "critical", message: "Display 3 offline", targetType: "screen", targetId: screenId, details: { screenId } },
      { clientId: f.ids.A, type: "reconcile_drift", level: "warning", adminOnly: true, message: "drift layout_missing", targetType: "reconcile", targetId: `${screenId}:layout_missing`, details: { screenId, kind: "layout_missing" } },
    ]);
    const overview = await overviewHtml();
    expect(overview).toContain(`Screen “${EN_NEUTRAL(3)}”`);
    expect(overview).toContain(`Difference · screen “${EN_NEUTRAL(3)}”`);
    expect(overview).not.toContain(FR_NEUTRAL(3));
    const drifts = await markup(async () => (await import("@/app/admin/ecarts/page")).default());
    expect(drifts).toContain(EN_NEUTRAL(3));
    expect(drifts).not.toContain(FR_NEUTRAL(3));
    await adminLocale("fr");
    const frOverview = await overviewHtml();
    expect(frOverview).toContain(FR_NEUTRAL(3));
    expect(frOverview).not.toContain(EN_NEUTRAL(3));
    const frDrifts = await markup(async () => (await import("@/app/admin/ecarts/page")).default());
    expect(frDrifts).toContain(FR_NEUTRAL(3));
    expect(frDrifts).not.toContain(EN_NEUTRAL(3));
  });

  it("isolation : l'ancien client ne voit plus l'écran retiré ni ses pages/actions admin", async () => {
    const screenId = screenOf[3]!;
    await assign(screenId, f.ids.A, "Terrasse");
    await release(screenId);
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    const merchant = await merchantScreens();
    expect(merchant).not.toMatch(/Terrasse|Unassigned screen|Écran non attribué/);
    const page = await screenHtml(screenId);
    expect(page).toMatch(/^(→ |404$)/);
    expect(page).not.toContain("Unassigned screen");
    const overview = await overviewHtml();
    expect(overview).toMatch(/^(→ |404$)/);
    // Action admin par le commerçant : refusée, rien ne change en base.
    const a = await import("@/app/admin/gestion-actions");
    const r = await attempt(() =>
      a.attribuerEcran(idle, form({ screenId, clientId: f.ids.A, nom: "Volé", attenduClientId: "", attenduTacheId: "" })),
    ).catch((e: unknown) => e);
    expect(r).not.toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
    expect(row!.clientId).toBeNull();
    expect(row!.name).toBe(FR_NEUTRAL(3));
  });
});
