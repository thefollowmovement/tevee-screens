// QA T132 — « Revérifier » de bout en bout contre le Xibo simulé (serveur HTTP)
// puis texte rendu sur la page « Écarts avec Xibo » (/admin/ecarts), en
// français et en anglais : campagne en cours dont la mise à jour a échoué
// (Xibo répond 500 / connexion coupée), publication en échec, campagne mise
// en pause dont l'arrêt a échoué (T103, nom cité après la phrase « partielle »),
// écran passé à un autre client (nom masqué), et vérification complète (aucun
// « partielle »). Puis contrôles statiques : mêmes variables en FR et EN,
// ancien texte absent du code, des tests, des scripts et du parcours
// navigateur ; changement d'heure et minuit pour « hier à » / « le … à ».
//
// Chemin réel : action serveur `reverifierEcran` → garde → base PGlite →
// worker (`runNextJob`) → Xibo simulé → page admin rendue côté serveur.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
// Dates du parcours calculées depuis l'horloge (vert avec TEST_AVANCE_JOURS) ;
// dates fixes seulement dans les tests purs (avec leur propre « maintenant »).
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign, pauseCampaign, updateCampaign } from "@/server/campaigns/service";
import {
  alerts,
  auditLog,
  campaignXiboEvents,
  campaigns,
  clients,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  sessions,
  users,
} from "@/server/db/schema";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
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
  usePathname: () => "/admin/ecarts",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

// --- Textes attendus (écrits en dur : jamais relus dans les dictionnaires) ----

const NB = "\u00a0";
const FR_SENTENCE =
  "vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication ou mise à jour d'une campagne en échec, ou élément manquant).";
const EN_SENTENCE =
  "partial check, part of the screen couldn't be compared (last publish or campaign update failed, or an item is missing).";
const FR_CLEAN_REST = "Aucun écart sur la partie comparée.";
const EN_CLEAN_REST = "No differences on the compared part.";
const OLD_FR = "dernière publication en échec ou élément manquant";
const OLD_EN = "last publish failed or an item is missing";
/** « Revérifié à 14:32 : » / « Checked again at 2:32 PM: » (heure de Paris, aujourd'hui). */
const FR_HEAD = `^Revérifié à \\d{2}:\\d{2}${NB}: `;
const EN_HEAD = `^Checked again at \\d{1,2}:\\d{2}${NB}[AP]M: `;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (head: string, tail: string) => new RegExp(`${head}${esc(tail)}$`);

const frStopped = (name: string) =>
  `La campagne «\u00a0${name}\u00a0» n'est plus prévue sur cet écran, mais sa dernière mise à jour a échoué${NB}: elle passe peut-être encore.`;
const enStopped = (name: string) =>
  `Campaign “${name}” is no longer scheduled on this screen, but its last update failed: it may still be showing.`;

// --- Banc ---------------------------------------------------------------------

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
let adminCtx: AccessContext;
let clientA: AccessContext;
const screenOf: Record<number, string> = {};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  data = createDataAccess(f.handle.db);
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t132-qa-"));
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, publishPollMs: 1, publishInlineWaitMs: 200, publishRecheckMs: 50 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  adminCtx = { userId: f.ids.admin, role: "admin", clientId: null };
  clientA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
});

afterAll(async () => {
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(campaignXiboEvents);
  await db.delete(campaigns);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
});

afterEach(async () => {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
});

// --- Outils -------------------------------------------------------------------

const db = () => f.handle.db;

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
  throw new Error("La file de tâches ne se vide pas.");
}
async function inject(fault: Record<string, unknown>) {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(fault) });
  expect(r.ok).toBe(true);
}
async function clearFaults() {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
}
const jobById = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0]!;
/**
 * Fait tourner le worker jusqu'à la fin de la tâche : une publication attend
 * que l'écran ait téléchargé (état « waiting » avec une relecture plus tard),
 * on patiente alors un peu au lieu de conclure trop tôt.
 */
async function runUntilDone(jobId: string, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const current = await jobById(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(deps, JOB_HANDLERS))) await new Promise((r) => setTimeout(r, 20));
  }
  return jobById(jobId);
}

/** Écran Xibo n° 1 attribué au client A et préparé pour de vrai par le worker. */
async function preparedScreen(): Promise<string> {
  const screenId = screenOf[1]!;
  await assignScreen(adminCtx, screenId, f.ids.A, "Vitrine", { data, storageDir });
  await runAll();
  const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
  expect(row!.xiboLayoutId, "écran préparé").not.toBeNull();
  return screenId;
}

async function makeMedia(name: string, clientId = f.ids.A) {
  const xiboMediaId = nextId(mock.state, "media");
  mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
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
  const [row] = await db()
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

/** Date du jour à Paris décalée de `days` (AAAA-MM-JJ). */
function parisDay(days: number): string {
  const d = new Date(deps.now().getTime() + days * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function campaignInput(name: string, mediaId: string, screenId: string) {
  return {
    name,
    frequency: "daily" as const,
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: parisDay(0),
    endDate: parisDay(30),
    mode: "replace" as const,
    mediaIds: [mediaId],
    screenIds: [screenId],
  };
}
const lastSyncOf = async (campaignId: string) =>
  (
    await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
      .orderBy(jobs.createdAt)
  ).at(-1)!;

/** « Revérifier » par la vraie action serveur (admin connecté), puis le worker. */
async function reverify(screenId: string) {
  state.headers = await f.login("admin");
  const a = await import("@/app/admin/gestion-actions");
  const fd = new FormData();
  fd.set("screenId", screenId);
  expect(await a.reverifierEcran({ status: "idle" }, fd)).toEqual({ status: "idle" });
  const [job] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "reconcile"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(sql`${jobs.createdAt} desc`)
    .limit(1);
  await runAll();
  const done = await jobById(job!.id);
  expect(done.status).toBe("succeeded");
  return done;
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Page /admin/ecarts rendue dans la langue du compte admin. */
async function driftsPage(locale: "fr" | "en"): Promise<string> {
  await db().update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
  const page = (await import("@/app/admin/ecarts/page")).default;
  let result: unknown;
  try {
    result = await page();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
  return decode(renderToStaticMarkup(result as ReactElement));
}

/** Résultat affiché sur la carte de l'écran : état et texte exact (espaces insécables gardées). */
async function shown(screenId: string, locale: "fr" | "en") {
  const html = await driftsPage(locale);
  const cards = html.split('data-testid="ecart-ecran"').slice(1);
  const card = cards.find((c) => c.startsWith(` data-ecran="${screenId}"`));
  expect(card, `carte de l'écran (${locale})`).toBeDefined();
  const m = card!.match(/data-testid="resultat-verification" data-etat="([a-z_]+)"[^>]*>([^<]*)<\/p>/);
  expect(m, `résultat sur la carte (${locale})`).not.toBeNull();
  return { html, card: card!, state: m![1]!, text: m![2]! };
}

/** Les deux langues : état « partiel », texte exact (phrase + reste), aucun ancien texte, pas de bandeau « aucun écart ». */
async function expectPartialBoth(screenId: string, fr: string, en: string) {
  const frView = await shown(screenId, "fr");
  expect(frView.state).toBe("partial");
  expect(frView.text).toMatch(exactly(FR_HEAD, fr));
  expect(frView.html).not.toContain(OLD_FR);
  expect(frView.html).not.toContain('data-testid="aucun-ecart"');
  const enView = await shown(screenId, "en");
  expect(enView.state).toBe("partial");
  expect(enView.text).toMatch(exactly(EN_HEAD, en));
  expect(enView.html).not.toContain(OLD_EN);
  expect(enView.html).not.toContain('data-testid="aucun-ecart"');
  // Aucune phrase française sur la page anglaise de la vérification.
  expect(enView.text).not.toMatch(/[àâçéèêëîïôûùüÿœ«»]/i);
  return { fr: frView, en: enView };
}

// --- Parcours ------------------------------------------------------------------

describe("QA T132 — parcours « Revérifier » contre le Xibo simulé, texte sur la page", () => {
  it("contrôle : campagne en cours bien envoyée → « aucun écart », jamais « partielle »", async () => {
    const screenId = await preparedScreen();
    const promo = await makeMedia("Promo");
    const { campaign } = await createCampaign(clientA, campaignInput("Brunch", promo.id, screenId), { data, now: deps.now() });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("succeeded");
    await reverify(screenId);
    const fr = await shown(screenId, "fr");
    expect(fr.state).toBe("clean");
    expect(fr.text).toMatch(new RegExp(`${FR_HEAD}aucun écart\\.$`));
    const en = await shown(screenId, "en");
    expect(en.state).toBe("clean");
    expect(en.text).toMatch(new RegExp(`${EN_HEAD}no differences\\.$`));
    for (const t of [fr.html, en.html]) expect(t).not.toMatch(/partielle|partial check/);
  });

  it("campagne en cours dont la mise en place échoue (Xibo répond 500 sur les passages) → partielle, nouveau texte FR et EN, aucun nom cité", async () => {
    const screenId = await preparedScreen();
    const promo = await makeMedia("Promo");
    await inject({ type: "http", path: "/api/schedule*", status: 500 });
    const { campaign } = await createCampaign(clientA, campaignInput("Happy hour", promo.id, screenId), { data, now: deps.now() });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("failed");
    await clearFaults();
    await reverify(screenId);
    const { fr, en } = await expectPartialBoth(screenId, `${FR_SENTENCE} ${FR_CLEAN_REST}`, `${EN_SENTENCE} ${EN_CLEAN_REST}`);
    // Campagne en cours : pas la phrase des campagnes arrêtées (T103).
    expect(fr.text).not.toContain("Happy hour");
    expect(en.text).not.toContain("Happy hour");
    expect(fr.text).not.toContain("n'est plus prévue");
    expect(en.text).not.toContain("no longer scheduled");
  });

  it("campagne en cours bien envoyée puis modification en échec (connexion à Xibo coupée) → partielle", async () => {
    const screenId = await preparedScreen();
    const promo = await makeMedia("Promo");
    const input = campaignInput("Menu du midi", promo.id, screenId);
    const { campaign } = await createCampaign(clientA, input, { data, now: deps.now() });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("succeeded");
    await inject({ type: "http", path: "/api/*", network: true });
    await updateCampaign(clientA, campaign.id, { ...input, endDate: parisDay(20) }, { data, now: deps.now() });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("failed");
    await clearFaults();
    await reverify(screenId);
    await expectPartialBoth(screenId, `${FR_SENTENCE} ${FR_CLEAN_REST}`, `${EN_SENTENCE} ${EN_CLEAN_REST}`);
  });

  it("publication en échec après une publication réussie (Xibo répond 500) → partielle, même phrase", async () => {
    const screenId = await preparedScreen();
    const first = await makeMedia("Ardoise");
    await addScreenItem(clientA, screenId, { mediaId: first.id }, data);
    const ok = await requestPublish(clientA, screenId, data);
    expect((await runUntilDone(ok.job.id)).status).toBe("succeeded");

    const second = await makeMedia("Carte");
    await addScreenItem(clientA, screenId, { mediaId: second.id }, data);
    await inject({ type: "http", path: "/api/*", status: 500 });
    const ko = await requestPublish(clientA, screenId, data);
    expect((await runUntilDone(ko.job.id)).status).toBe("failed");
    await runAll();
    await clearFaults();
    const done = await reverify(screenId);
    const drifts = (done.payload as { result?: { drifts?: number } }).result?.drifts ?? -1;
    expect(drifts).toBeGreaterThanOrEqual(0);
    const rest = (lang: "fr" | "en") =>
      drifts === 0
        ? lang === "fr"
          ? FR_CLEAN_REST
          : EN_CLEAN_REST
        : lang === "fr"
          ? `${drifts} ${drifts === 1 ? "écart toujours présent" : "écarts toujours présents"}.`
          : `${drifts} ${drifts === 1 ? "difference" : "differences"} still there.`;
    await expectPartialBoth(screenId, `${FR_SENTENCE} ${rest("fr")}`, `${EN_SENTENCE} ${rest("en")}`);
  });

  it("campagne mise en pause dont l'arrêt échoue (T103) → nouvelle phrase PUIS le nom de la campagne, FR et EN", async () => {
    const screenId = await preparedScreen();
    const promo = await makeMedia("Promo");
    const { campaign } = await createCampaign(clientA, campaignInput("Soldes d'hiver", promo.id, screenId), { data, now: deps.now() });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("succeeded");
    await inject({ type: "http", path: "/api/*", status: 500 });
    await pauseCampaign(clientA, campaign.id, { data });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("failed");
    await clearFaults();
    await reverify(screenId);
    const { fr, en } = await expectPartialBoth(
      screenId,
      `${FR_SENTENCE} ${FR_CLEAN_REST} ${frStopped("Soldes d'hiver")}`,
      `${EN_SENTENCE} ${EN_CLEAN_REST} ${enStopped("Soldes d'hiver")}`,
    );
    // Une seule phrase « partielle », une seule mention du nom.
    expect(fr.text.match(/vérification partielle/g)).toHaveLength(1);
    expect(fr.text.match(/Soldes d'hiver/g)).toHaveLength(1);
    expect(en.text.match(/partial check/g)).toHaveLength(1);
  });

  it("autre client : écran passé au client B après la vérification de A → phrase « partielle » seule, jamais le nom de la campagne de A", async () => {
    const screenId = await preparedScreen();
    const promo = await makeMedia("Promo");
    const { campaign } = await createCampaign(clientA, campaignInput("Secret de A", promo.id, screenId), { data, now: deps.now() });
    await runAll();
    await inject({ type: "http", path: "/api/*", status: 500 });
    await pauseCampaign(clientA, campaign.id, { data });
    await runAll();
    expect((await lastSyncOf(campaign.id)).status).toBe("failed");
    await clearFaults();
    await reverify(screenId);
    // Le retrait par l'admin est refusé tant que l'écran est dans une campagne
    // de A (règle produit) : l'écran est passé à B directement en base, sans
    // nouvelle revérification (même montage que les tests T103).
    await expect(unassignScreen(adminCtx, screenId, { data, storageDir })).rejects.toThrow(/campagnes/);
    const [rB] = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.B)).orderBy(restaurants.createdAt);
    await db().update(screens).set({ clientId: f.ids.B, restaurantId: rB!.id, name: "Comptoir B" }).where(eq(screens.id, screenId));
    const [row] = await db().select().from(screens).where(eq(screens.id, screenId));
    expect(row!.clientId).toBe(f.ids.B);
    const fr = await shown(screenId, "fr");
    const en = await shown(screenId, "en");
    expect(fr.html).not.toContain("Secret de A");
    expect(en.html).not.toContain("Secret de A");
    expect(fr.state).toBe("partial");
    expect(fr.text).toMatch(exactly(FR_HEAD, `${FR_SENTENCE} ${FR_CLEAN_REST}`));
    expect(en.text).toMatch(exactly(EN_HEAD, `${EN_SENTENCE} ${EN_CLEAN_REST}`));
  });
});

// --- Textes : dictionnaires, ancien texte, dates -----------------------------

describe("QA T132 — texte « partielle » : dictionnaires et ancien texte", () => {
  const vars = (s: string) => (s.match(/\{[a-zA-Z]+\}/g) ?? []).sort();

  it("FR et EN : exactement `{when}` puis `{rest}`, une fois chacune, et les trois raisons", () => {
    const fr = adminFr["admin.check.partial"];
    const en = adminEn["admin.check.partial"];
    expect(vars(fr)).toEqual(["{rest}", "{when}"]);
    expect(vars(en)).toEqual(["{rest}", "{when}"]);
    expect(fr).toBe(`Revérifié {when}${NB}: ${FR_SENTENCE} {rest}`);
    expect(en).toBe(`Checked again {when}: ${EN_SENTENCE} {rest}`);
    expect(fr).not.toContain(OLD_FR);
    expect(en).not.toContain(OLD_EN);
    for (const t of [fr, en]) expect(t).not.toMatch(/xibo|layout|display|schedule|event|playlist|widget|sync/i);
  });

  it("espace insécable écrite `\\u00a0` dans la source, jamais en caractère brut, sur la ligne du texte", async () => {
    for (const file of ["src/i18n/admin/fr.ts", "src/i18n/admin/en.ts"]) {
      const source = await readFile(path.join(process.cwd(), file), "utf8");
      const start = source.indexOf('"admin.check.partial":');
      expect(start, file).toBeGreaterThan(0);
      // La clé et sa valeur (ligne suivante, format de Prettier).
      const entry = source.slice(start).split("\n").slice(0, 2).join("\n");
      expect(entry, file).toContain("{rest}");
      expect(entry, file).not.toMatch(/[\u00a0\u202f\u200b\u2009\ufeff]/);
      if (file.endsWith("fr.ts")) expect(entry).toContain("\\u00a0: vérification partielle");
    }
  });

  it("ancien texte absent du code, des tests, des scripts et des parcours navigateur (hors historique docs)", async () => {
    const roots = ["src", "e2e", "scripts", "mock-xibo"];
    const self = path.join(process.cwd(), "src/worker/ecarts-page.t132.qa.test.tsx");
    const hits: string[] = [];
    async function walk(dir: string) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && !e.name.startsWith(".")) await walk(p);
        } else if (/\.(tsx?|mjs|cjs|js|json|md)$/.test(e.name) && p !== self) {
          const content = await readFile(p, "utf8");
          if (content.includes(OLD_FR) || content.includes(OLD_EN) || /publication en échec ou élément/.test(content)) hits.push(p);
        }
      }
    }
    for (const r of roots) await walk(path.join(process.cwd(), r));
    for (const doc of ["docs/produit.md", "docs/installation.md", "docs/xibo-api.md", "README.md"]) {
      try {
        const content = await readFile(path.join(process.cwd(), doc), "utf8");
        if (content.includes(OLD_FR) || content.includes(OLD_EN)) hits.push(doc);
      } catch {
        // document absent : rien à vérifier
      }
    }
    expect(hits).toEqual([]);
  });
});

describe("QA T132 — nouveau texte autour de minuit et des changements d'heure (Paris)", () => {
  const job = (result: unknown, finishedAt: Date) => ({
    id: "qa-t132",
    status: "succeeded" as const,
    payload: { result },
    error: null,
    finishedAt,
    updatedAt: finishedAt,
  });
  const partial = { outcome: "checked", drifts: 2, partial: true, campaigns: ["Brunch"] };

  it("fini à 23:59 à Paris la veille du passage à l'heure d'été, lu après 03:00 : « hier à 23:59 »", () => {
    // 28/03/2026 23:59 Paris (UTC+1) = 22:59 UTC ; lu le 29/03 à 10:00 Paris (UTC+2) = 08:00 UTC.
    const v = reconcileCheckView(job(partial, new Date("2026-03-28T22:59:00Z")), new Date("2026-03-29T08:00:00Z"), "fr", { showCampaigns: true });
    expect(v.state).toBe("partial");
    expect(v.text).toBe(
      `Revérifié hier à 23:59${NB}: ${FR_SENTENCE} 2 écarts toujours présents. ${frStopped("Brunch")}`,
    );
    const e = reconcileCheckView(job(partial, new Date("2026-03-28T22:59:00Z")), new Date("2026-03-29T08:00:00Z"), "en", { showCampaigns: true });
    expect(e.text).toBe(`Checked again yesterday at 11:59${NB}PM: ${EN_SENTENCE} 2 differences still there. ${enStopped("Brunch")}`);
  });

  it("fini pendant l'heure répétée du passage à l'heure d'hiver (02:30 la 2e fois) : heure de Paris juste", () => {
    // 25/10/2026 : 01:30 UTC = 02:30 Paris (UTC+1, deuxième passage).
    const v = reconcileCheckView(
      job({ outcome: "checked", drifts: 0, partial: true }, new Date("2026-10-25T01:30:00Z")),
      new Date("2026-10-25T09:00:00Z"),
      "fr",
      { showCampaigns: true },
    );
    expect(v.text).toBe(`Revérifié à 02:30${NB}: ${FR_SENTENCE} ${FR_CLEAN_REST}`);
  });

  it("fini à 00:00 pile à Paris, lu le surlendemain : « le … à 00:00 », même phrase", () => {
    const v = reconcileCheckView(
      job({ outcome: "checked", drifts: 1, partial: true }, new Date("2026-12-24T23:00:00Z")),
      new Date("2026-12-27T10:00:00Z"),
      "fr",
      { showCampaigns: true },
    );
    expect(v.text).toMatch(new RegExp(`^Revérifié le .+ à 00:00${NB}: ${esc(FR_SENTENCE)} 1 écart toujours présent\\.$`));
  });
});
