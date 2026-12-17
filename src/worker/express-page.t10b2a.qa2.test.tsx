// QA T10b2a, tour 2 : « Réessayer l'arrêt » d'une diffusion annulée sans
// numéro d'événement (rafale, deux onglets, autre client, dernière tâche
// réussie, nettoyage automatique en parallèle), réponse de création perdue
// puis arrêt en panne, rechargement automatique borné. Même banc d'essai que
// `express-page.t10b2a.qa.test.tsx` (copié) :
// QA T10b2a : parcours de bout en bout de la PAGE « Diffusion express » contre
// le Xibo simulé. Données de la page (loadExpressPage) → valeurs par défaut du
// formulaire (visuel choisi + écrans cochés d'office, « 1 heure ») → action
// `lancerDiffusion` → tâche `sync_express` exécutée par le worker (événement
// créé dans le simulé) → page rendue (« En cours », « Arrêter », « Remplacera »)
// → `annulerDiffusion` → retrait. Pannes : 500 à l'arrêt (« Réessayer
// l'arrêt »), jeton expiré. Isolation : B ne voit jamais rien de A (page et
// données envoyées au navigateur). Seuls `next/headers`, `next/navigation`,
// `next/cache` et l'auto-rafraîchissement (pour lire son état) sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_CANCEL_REQUESTED,
  EXPRESS_FORM_IDLE,
  type ExpressActionState,
  type ExpressFormState,
} from "@/app/(client)/diffusion-express/express-state";
import { DEFAULT_DURATION_MINUTES } from "@/app/(client)/diffusion-express/express-form";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { loadExpressPage, type ExpressPageData } from "@/server/express/page-data";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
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
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// L'auto-rafraîchissement ne rend rien : on le remplace par un repère lisible.
vi.mock("@/components/auto-refresh", async () => {
  const { createElement: h } = await import("react");
  return { AutoRefresh: ({ active }: { active: boolean }) => h("span", { "data-auto-refresh": active ? "oui" : "non" }) };
});

const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/(?!medias\/)|\b[45]\d\d\b|token|tâche|job|http/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
const ids = { vitrine: "", caisse: "", fourB: "", promo: "", promoB: "" };
const ctx = {} as { a: AccessContext; b: AccessContext; adminAsA: AccessContext };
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-page-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 800 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 1000, screenshotPollMs: 20 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  data = createDataAccess(db);
  ctx.a = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctx.b = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
  ctx.adminAsA = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A };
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
  const prepared = await db.select().from(jobs).where(eq(jobs.type, "prepare_screen"));
  expect(prepared.map((j) => j.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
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
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  // État des écrans dans NOTRE base (ce que lit la page) : Vitrine et Four en
  // ligne, Caisse hors ligne depuis 3 h.
  const now = new Date();
  await db.update(screens).set({ online: true, lastSeenAt: now, mediaStatus: "up_to_date" }).where(eq(screens.id, ids.vitrine));
  await db.update(screens).set({ online: true, lastSeenAt: now, mediaStatus: "up_to_date" }).where(eq(screens.id, ids.fourB));
  await db
    .update(screens)
    .set({ online: false, lastSeenAt: new Date(now.getTime() - 3 * 3_600_000), mediaStatus: "up_to_date" })
    .where(eq(screens.id, ids.caisse));
  state.headers = await f.login("a");
});

function decode(html: string): string {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

async function page(): Promise<string> {
  const { default: Page } = await import("@/app/(client)/diffusion-express/page");
  return decode(renderToStaticMarkup((await Page()) as ReactElement));
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  return actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
}

async function cancel(id: string, espaceClientId: string): Promise<ExpressActionState> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  return actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData({ id, espaceClientId }));
}

/** Ce que le formulaire enverrait sans rien toucher, sauf le choix du visuel (parcours court). */
function defaultForm(pageData: ExpressPageData, espaceClientId: string, mediaId: string) {
  return {
    espaceClientId,
    mediaId,
    screenIds: pageData.screens.filter((s) => s.checkedByDefault).map((s) => s.id),
    fin: "duree",
    dureeMinutes: String(DEFAULT_DURATION_MINUTES),
  };
}

async function lastOf(clientId: string) {
  const rows = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
  return rows.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)).at(-1)!;
}
const row = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const lines = (html: string) => html.split('<li data-testid="diffusion"').slice(1);


const ACTIVE = ["pending", "running", "waiting"];
async function jobsOf(id: string) {
  // Trié : sans cela, la base peut rendre les lignes dans n'importe quel ordre et `.at(-1)` n'est pas la plus récente.
  return (await f.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id)).filter((j) => j.type === "sync_express" && j.payload.broadcastId === id);
}
const activeJobsOf = async (id: string) => (await jobsOf(id)).filter((j) => ACTIVE.includes(j.status));
const lineFor = (html: string, id: string) => lines(html).find((l) => l.includes(`value="${id}"`));
const layoutOf = (id: string) => [...mock.state.layouts.values()].filter((l) => l.layout === `tevee-express-${id}`);
const eventsOfLayout = (id: string) => {
  const campaigns = new Set(layoutOf(id).map((l) => l.campaignId));
  return [...mock.state.events.values()].filter((e) => e.campaignId !== null && campaigns.has(e.campaignId));
};

/** Arrêtée pendant « En préparation », retrait en échec (panne) : annulée, sans numéro, dernière tâche en échec. */
async function stuckWithoutEvent() {
  const pd = await loadExpressPage(ctx.a, new Date(), { data });
  expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
  const b = await lastOf(f.ids.A);
  expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
  // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
  mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 500 });
  await runAll();
  mock.clearFaults();
  expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  expect((await jobsOf(b.id)).at(-1)).toBeDefined();
  expect(await activeJobsOf(b.id)).toHaveLength(0);
  return b;
}

/** Remet la diffusion au propre (pour ne pas gêner les cas suivants). */
async function settle(id: string) {
  mock.clearFaults();
  await runAll();
  const { scheduleExpressCleanups } = await import("@/worker/jobs/express");
  await scheduleExpressCleanups(deps);
  await runAll();
  expect(await activeJobsOf(id)).toHaveLength(0);
}

describe("QA T10b2a tour 2 — « Réessayer l'arrêt » sans numéro d'événement", () => {
  it("rafale (double clic / deux onglets simultanés) : une seule demande acceptée, une seule tâche active", async () => {
    const b = await stuckWithoutEvent();
    const before = (await jobsOf(b.id)).length;
    const results = await Promise.all([cancel(b.id, f.ids.A), cancel(b.id, f.ids.A), cancel(b.id, f.ids.A)]);
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(results.filter((r) => r.status === "error")).toHaveLength(2);
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    expect((await jobsOf(b.id)).length).toBe(before + 1);
    // Deuxième onglet, un peu plus tard (la tâche n'a pas encore tourné) : refusé, pas de bouton.
    expect((await cancel(b.id, f.ids.A)).status).toBe("error");
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    const html = await page();
    expect(lineFor(html, b.id)).toBeUndefined(); // aucun bouton pour cette ligne
    expect(html).toContain('data-auto-refresh="oui"');
    // Le nettoyage automatique ne crée pas une deuxième tâche pendant ce nouvel essai.
    const { scheduleExpressCleanups } = await import("@/worker/jobs/express");
    await scheduleExpressCleanups(deps);
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await jobsOf(b.id)).at(-1)?.status).toBe("succeeded");
    await settle(b.id);
  });

  it("nettoyage automatique d'abord, clic ensuite : le clic est refusé (une seule tâche)", async () => {
    const b = await stuckWithoutEvent();
    const { scheduleExpressCleanups } = await import("@/worker/jobs/express");
    await scheduleExpressCleanups(deps);
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    expect((await cancel(b.id, f.ids.A)).status).toBe("error");
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    await settle(b.id);
  });

  it("client B relance l'arrêt de la diffusion de A (identifiant forgé, avec son espace ou celui de A) : refusé, aucune tâche, rien ne fuit", async () => {
    const b = await stuckWithoutEvent();
    const before = (await jobsOf(b.id)).length;
    state.headers = await f.login("b");
    for (const espace of [f.ids.B, f.ids.A]) {
      const r = await cancel(b.id, espace);
      expect(r.status).toBe("error");
      expect(JSON.stringify(r)).not.toContain("Promo café");
    }
    expect((await jobsOf(b.id)).length).toBe(before);
    expect(await activeJobsOf(b.id)).toHaveLength(0);
    expect(await page()).not.toContain(b.id);
    state.headers = await f.login("a");
    // A, lui, peut encore relancer.
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await settle(b.id);
  });

  it("annulée sans numéro d'événement dont la dernière tâche a RÉUSSI : rien à faire → refusée, pas de bouton, pas de rechargement", async () => {
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await jobsOf(b.id)).at(-1)?.status).toBe("succeeded");
    const before = (await jobsOf(b.id)).length;
    expect((await cancel(b.id, f.ids.A)).status).toBe("error");
    expect((await jobsOf(b.id)).length).toBe(before);
    const html = await page();
    expect(lineFor(html, b.id)).toBeUndefined();
    const shown = lines(html).filter((l) => l.startsWith(' data-statut="stopping"'));
    expect(shown).toHaveLength(0);
    expect(html).toContain('data-auto-refresh="non"');
  });

  it("annulée normalement (événement retiré) puis panne : un nouvel « Arrêter » reste refusé (jamais de tâche inutile)", async () => {
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(eventsOfLayout(b.id)).toHaveLength(0);
    expect((await cancel(b.id, f.ids.A)).status).toBe("error");
    expect(await activeJobsOf(b.id)).toHaveLength(0);
  });
});

describe("QA T10b2a tour 2 — parcours : réponse de création perdue, arrêt en panne, nouvel essai", () => {
  it("événement créé dans le simulé sans numéro enregistré → arrêt + panne → « Réessayer l'arrêt » → serveur rétabli → « Annulée », plus d'événement ni de mise en page", async () => {
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    // Création de l'événement : faite dans le simulé, réponse perdue (500 après coup).
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    expect(await runNextJob(deps, JOB_HANDLERS)).toBeTruthy();
    expect(eventsOfLayout(b.id)).toHaveLength(1);
    expect((await row(b.id)).xiboEventId).toBeNull();

    // Le commerçant arrête ; le serveur des écrans tombe en panne pendant le retrait.
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
    mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 500 });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await activeJobsOf(b.id)).toHaveLength(0);
    expect(eventsOfLayout(b.id)).toHaveLength(1); // toujours planifié sur l'écran

    let html = await page();
    const line = lineFor(html, b.id)!;
    expect(line).toBeDefined();
    expect(line.startsWith(' data-statut="stopping"')).toBe(true);
    expect(line).toContain("Arrêt en cours");
    expect(line).toMatch(/Réessayer l'arrêt/);
    expect(line).not.toMatch(JARGON);
    expect(html).toContain('data-auto-refresh="non"'); // échec pour de bon : pas de rechargement sans fin

    // Nouvel essai pendant la panne : accepté, échoue encore, le bouton revient.
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    expect(await page()).toContain('data-auto-refresh="oui"');
    await runAll();
    expect(eventsOfLayout(b.id)).toHaveLength(1);
    html = await page();
    expect(lineFor(html, b.id)).toMatch(/Réessayer l'arrêt/);
    expect(html).toContain('data-auto-refresh="non"');

    // Serveur rétabli : nouvel essai → l'événement et la mise en page sont retirés.
    mock.clearFaults();
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    expect(await activeJobsOf(b.id)).toHaveLength(1);
    await runAll();
    expect(eventsOfLayout(b.id)).toHaveLength(0);
    expect(layoutOf(b.id)).toHaveLength(0);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    html = await page();
    const done = lines(html).find((l) => l.includes(`>Promo café<`) && l.startsWith(' data-statut="cancelled"'));
    expect(done).toBeDefined();
    expect(lineFor(html, b.id)).toBeUndefined(); // plus de bouton
    expect(html).toContain('data-auto-refresh="non"');
    // Plus rien à faire : un nouveau clic (onglet resté ouvert) est refusé.
    expect((await cancel(b.id, f.ids.A)).status).toBe("error");
    expect(await activeJobsOf(b.id)).toHaveLength(0);
  });
});
