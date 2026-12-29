// T06b : interface admin (vue d'ensemble, attribution d'un écran, clients et
// utilisateurs), de bout en bout : page / action serveur → garde → session
// better-auth → base PGlite, puis worker (tâche « prepare_screen ») contre le
// Xibo simulé. Seuls `next/headers`, `next/navigation` et `next/cache` sont
// simulés. (Fichier rangé hors de src/app : il importe le Xibo simulé.)
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { count, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { SCREEN_CHANGED_MEANWHILE } from "@/server/auth";
import { createAuthFixture, visible, withoutIds, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  accounts,
  auditLog,
  campaignScreens,
  campaigns,
  clients,
  jobs,
  screens,
  sessions,
  users,
} from "@/server/db/schema";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { screenObjectName } from "./jobs/prepare-screen";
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
/** Écrans créés par la synchro (non attribués), par numéro d'écran Xibo. */
const screenOf: Record<number, string> = {};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t06b-"));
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
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  // La synchro (worker) crée en base les 3 écrans du Xibo simulé, non attribués.
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
});

afterEach(async () => {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
});

// --- Outils -------------------------------------------------------------------

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

/** Résultat d'un appel : valeur, « → url » (redirection) ou « 404 ». */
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

/** HTML rendu (entités décodées), « → url » ou « 404 ». */
async function render(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const idle = { status: "idle" } as const;
const actions = () => import("@/app/admin/gestion-actions");
const pages = async () => ({
  overview: (await import("@/app/admin/page")).default,
  clientsList: (await import("@/app/admin/clients/page")).default,
  client: (await import("@/app/admin/clients/[id]/page")).default,
  screen: (await import("@/app/admin/ecrans/[id]/page")).default,
  mesEcrans: (await import("@/app/(client)/ecrans/page")).default,
});
const noParams = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
const withId = (id: string, search: Record<string, string> = {}) => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(search),
});

const db = () => f.handle.db;
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
const prepareJobs = async (screenId: string) =>
  db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(jobs.createdAt);

/** Exécute les tâches jusqu'à ce que celle-ci soit terminée. */
async function runUntilDone(jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const [current] = await db().select().from(jobs).where(eq(jobs.id, jobId));
    if (current!.status === "succeeded" || current!.status === "failed") return current!;
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return (await db().select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
}

/** Objets du Xibo simulé dédiés à un écran (pour compter les doublons). */
function xiboFor(screenId: string) {
  const s = mock.state;
  const name = screenObjectName(screenId);
  const groups = [...s.displayGroups.values()].filter((g) => g.displayGroup === name);
  const playlists = [...s.playlists.values()].filter((p) => p.name === name);
  const playlistIds = playlists.map((p) => p.playlistId);
  const layouts = [...s.layouts.values()].filter((l) => l.sourceType === "playlist" && playlistIds.includes(l.sourceId));
  const groupIds = groups.map((g) => g.displayGroupId);
  const events = [...s.events.values()].filter((e) => e.displayGroupIds.some((g) => groupIds.includes(g)));
  return { groups, playlists, layouts, events };
}

async function inject(fault: Record<string, unknown>) {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify({ type: "http", ...fault }) });
  expect(r.ok).toBe(true);
}

/** Formulaire « Attribuer » tel que le rend la page pour un écran non attribué. */
async function assignForm(screenId: string, clientId: string, nom: string) {
  const [latest] = (await prepareJobs(screenId)).reverse();
  return form({ screenId, clientId, nom, attenduClientId: "", attenduTacheId: latest?.id ?? "" });
}

/** Formulaire d'un écran attribué (retirer, relancer, changer de client). */
async function screenForm(screenId: string, extra: Record<string, string> = {}) {
  const row = await screenRow(screenId);
  const [latest] = (await prepareJobs(screenId)).reverse();
  return form({ screenId, attenduClientId: row.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra });
}

// --- Accès ----------------------------------------------------------------------

describe("accès : pages et actions admin réservées à l'équipe Tevee hors espace", () => {
  async function snapshot() {
    const [j] = await db().select({ n: count() }).from(jobs);
    const [c] = await db().select({ n: count() }).from(clients);
    const [u] = await db().select({ n: count() }).from(users);
    const owners = (await db().select({ id: screens.id, clientId: screens.clientId }).from(screens)).map((s) => `${s.id}:${s.clientId}`);
    const activeStates = (await db().select({ a: clients.active }).from(clients)).map((c) => c.a);
    const userStates = (await db().select({ a: users.active }).from(users)).map((c) => c.a);
    return JSON.stringify({ j, c, u, owners: owners.sort(), activeStates, userStates });
  }

  /** Chaque action, appelée directement avec un formulaire forgé. */
  async function everyAction() {
    const a = await actions();
    const screenId = screenOf[1]!;
    const forged = form({
      screenId,
      clientId: f.ids.A,
      nom: "Piraté",
      attenduClientId: "",
      attenduTacheId: "",
      email: "pirate@example.com",
      userId: f.ids.userB,
      ville: "Paris",
    });
    return {
      attribuerEcran: () => a.attribuerEcran(idle, forged),
      retirerEcran: () => a.retirerEcran(idle, forged),
      relancerPreparation: () => a.relancerPreparation(idle, forged),
      creerClient: () => a.creerClient(idle, forged),
      creerUtilisateur: () => a.creerUtilisateur(idle, forged),
      desactiverClient: () => a.desactiverClient(forged),
      reactiverClient: () => a.reactiverClient(forged),
      desactiverUtilisateur: () => a.desactiverUtilisateur(forged),
      reactiverUtilisateur: () => a.reactiverUtilisateur(forged),
    };
  }

  it.each([
    ["anonyme", "→ /connexion"],
    ["client", "404"],
    ["admin dans l'espace d'un client", "404"],
  ] as const)("actions : %s → %s, rien n'est écrit", async (who, expected) => {
    if (who === "client") await as("a");
    else if (who === "admin dans l'espace d'un client") await asAdminIn(f.ids.A);
    else await as("anonyme");
    // L'espace ouvert écrit dans l'audit : on compare après l'ouverture.
    await db().delete(auditLog);
    const before = await snapshot();
    for (const [name, run] of Object.entries(await everyAction())) {
      expect(await attempt(run as () => Promise<unknown>), name).toBe(expected);
    }
    expect(await snapshot()).toBe(before);
    expect(await db().select().from(auditLog)).toEqual([]);
  });

  it.each([
    ["anonyme", "→ /connexion"],
    ["client", "404"],
    ["admin dans l'espace d'un client", "→ /ecrans"],
  ] as const)("pages : %s → %s", async (who, expected) => {
    if (who === "client") await as("b");
    else if (who === "admin dans l'espace d'un client") await asAdminIn(f.ids.A);
    else await as("anonyme");
    const p = await pages();
    expect(await render(() => p.overview(noParams as never))).toBe(expected);
    expect(await render(() => p.clientsList(noParams as never))).toBe(expected);
    expect(await render(() => p.client(withId(f.ids.A) as never))).toBe(expected);
    expect(await render(() => p.screen(withId(screenOf[1]!) as never))).toBe(expected);
  });

  it("admin : client ou écran inconnu (ou identifiant malformé) → 404", async () => {
    await as("admin");
    const p = await pages();
    expect(await render(() => p.client(withId("inconnu") as never))).toBe("404");
    expect(await render(() => p.screen(withId("inconnu") as never))).toBe("404");
    expect(await render(() => p.screen(withId("a\u0000b") as never))).toBe("404");
  });
});

// --- Vue d'ensemble -------------------------------------------------------------

describe("vue d'ensemble", () => {
  it("chiffres clés, tableau des clients, nouveaux écrans détectés avec leur nom Xibo", async () => {
    await as("admin");
    const html = await render(async () => (await pages()).overview(noParams as never));
    expect(html).toContain("Vue d'ensemble");
    expect(html).toMatch(/Clients actifs<\/span><strong[^>]*>2</);
    expect(html).toMatch(/Écrans gérés<\/span><strong[^>]*>0</);
    expect(html).toMatch(/Non attribués<\/span><strong[^>]*>3</);
    expect(html).toMatch(/Alertes ouvertes<\/span><strong[^>]*>\d+</);
    expect(html).toContain("Nouveaux écrans détectés (3)");
    expect(html).toContain("«\u00a0Écran démo 1 (en ligne)\u00a0»");
    expect(html).toContain("Écran Xibo n° 2 · Hors ligne");
    // Nom prérempli avec le nom Xibo ; clients actifs dans la liste.
    expect(html).toContain('value="Écran démo 1 (en ligne)"');
    expect(html).toContain(`<option value="${f.ids.A}">Le Comptoir</option>`);
    // Dernière publication : « Jamais » tant qu'aucun écran du client n'a été publié (T08c).
    expect(html.match(/data-testid="derniere-publication">Jamais</g)).toHaveLength(2);
    expect(html).toContain("Ouvrir son espace");
    // Aucun role="alert" au chargement.
    expect(html).not.toContain('role="alert"');
  });

  it("T08c : colonne « Dernière publication » = publication la plus récente des écrans du client (heure de Paris), « Jamais » sinon ; réservée à l'admin", async () => {
    // Deux écrans de A publiés (le plus récent l'emporte, heure d'été → +2 h), un écran de B jamais publié.
    await db().update(screens).set({ clientId: f.ids.A, publishedAt: new Date("2026-03-29T00:30:00Z") }).where(eq(screens.id, screenOf[1]!));
    await db().update(screens).set({ clientId: f.ids.A, publishedAt: new Date("2026-03-29T01:15:00Z") }).where(eq(screens.id, screenOf[2]!));
    await db().update(screens).set({ clientId: f.ids.B, publishedAt: null }).where(eq(screens.id, screenOf[3]!));
    await as("admin");
    const html = await render(async () => (await pages()).overview(noParams as never));
    const rowOf = (name: string) => html.slice(html.indexOf(name), html.indexOf("</tr>", html.indexOf(name)));
    // 01:15 UTC le 29 mars 2026 = 03:15 à Paris (passage à l'heure d'été la nuit même).
    expect(rowOf("Le Comptoir")).toContain(
      '<span data-testid="derniere-publication"><time dateTime="2026-03-29T01:15:00.000Z">29/03/2026 03:15</time></span>',
    );
    expect(rowOf("Boulangerie Martin")).toContain('<span data-testid="derniere-publication">Jamais</span>');
    // Client (A ou B) et admin dans un espace : pas de vue d'ensemble, ni la page, ni les données.
    for (const who of ["a", "b"] as const) {
      await as(who);
      expect(await render(async () => (await pages()).overview(noParams as never))).toBe("404");
    }
    const { loadAdminOverview } = await import("@/server/admin/overview");
    const clientCtx = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
    await expect(loadAdminOverview(clientCtx, new Date())).rejects.toThrow();
    await expect(loadAdminOverview({ ...clientCtx, userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B }, new Date())).rejects.toThrow();
  });

  it("client désactivé : absent du tableau et de la liste d'attribution", async () => {
    await db().update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    await as("admin");
    const html = await render(async () => (await pages()).overview(noParams as never));
    expect(html).not.toContain("Boulangerie Martin");
    expect(html).not.toContain(`value="${f.ids.B}"`);
    expect(html).toMatch(/Clients actifs<\/span><strong[^>]*>1</);
    // Et l'attribution à ce client est refusée par le moteur.
    const result = await (await actions()).attribuerEcran(idle, await assignForm(screenOf[1]!, f.ids.B, "Four"));
    expect(result).toEqual({ status: "error", message: "Ce client est désactivé\u00a0: réactivez-le avant de lui attribuer un écran." });
    expect(await prepareJobs(screenOf[1]!)).toEqual([]);
  });

  it("recherche d'un client (sans accents ni casse)", async () => {
    await as("admin");
    const html = await render(async () =>
      (await pages()).overview({ params: Promise.resolve({}), searchParams: Promise.resolve({ q: "comptoir" }) } as never),
    );
    const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
    expect(table).toContain("Le Comptoir");
    expect(table).not.toContain("Boulangerie Martin");
  });
});

// --- Attribution de bout en bout ---------------------------------------------------

describe("attribution de bout en bout contre le Xibo simulé", () => {
  it("attribuer → « Préparation en cours » → worker → écran dans « Mes écrans » du client, objets dans Xibo", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const fd = await assignForm(screenId, f.ids.A, "Vitrine");
    const outcome = await attempt(() => a.attribuerEcran(idle, fd));
    expect(outcome).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    const [job] = await prepareJobs(screenId);
    expect(job).toMatchObject({ status: "pending", clientId: f.ids.A, createdByRole: "admin" });
    expect((await screenRow(screenId)).name).toBe("Vitrine");

    // Avant le worker : jamais de faux succès.
    const p = await pages();
    let page = await render(() => p.screen(withId(screenId, { demande: "attribution" }) as never));
    expect(page).toContain("Préparation en cours");
    expect(page).toContain('data-etat="pending"');
    expect(page).not.toContain("Écran prêt");
    let overview = await render(() => p.overview(noParams as never));
    expect(overview).toContain("Préparations en cours ou en échec");
    expect(overview).toContain("Nouveaux écrans détectés (2)");

    // Le worker prépare l'écran dans Xibo.
    expect((await runUntilDone(job!.id)).status).toBe("succeeded");
    page = await render(() => p.screen(withId(screenId) as never));
    expect(page).toContain("Écran prêt");
    expect(page).toContain("Dossier du client dans Xibo — <span class=\"font-semibold\">fait</span>");
    expect(page).toContain("Détail technique");
    overview = await render(() => p.overview(noParams as never));
    expect(overview).toMatch(/Écrans gérés<\/span><strong[^>]*>1</);
    expect(overview).not.toContain("Préparations en cours ou en échec");

    const x = xiboFor(screenId);
    expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);

    // Le client voit l'écran dans « Mes écrans », sans jargon Xibo ; l'autre client non.
    await as("a");
    const mesEcrans = await render(() => p.mesEcrans(noParams as never));
    expect(mesEcrans).toContain("Vitrine");
    expect(mesEcrans).not.toMatch(/xibo|playlist|layout|tevee-ecran|display group/i);
    await as("b");
    expect(await render(() => p.mesEcrans(noParams as never))).not.toContain("Vitrine");
  });

  it("panne injectée : tâche en échec visible, « Réessayer », aucun doublon dans Xibo", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    // La création de la playlist échoue toujours (500) : la tâche finit en échec.
    await inject({ path: "/api/playlist", method: "POST", status: 500 });
    expect(await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.B, "Comptoir")))).toBe(
      `→ /admin/ecrans/${screenId}?demande=attribution`,
    );
    const [first] = await prepareJobs(screenId);
    const failed = await runUntilDone(first!.id);
    expect(failed.status).toBe("failed");

    const p = await pages();
    const page = await render(() => p.screen(withId(screenId) as never));
    expect(page).toContain("La préparation a échoué");
    expect(page).toContain('data-etat="failed"');
    expect(page).toMatch(/<button[^>]*type="submit"[^>]*>Réessayer/);
    expect(page).toContain("en échec");
    // Détail technique pour l'équipe Tevee : l'erreur de la tâche.
    expect(page).toContain(failed.error!);
    const overview = await render(() => p.overview(noParams as never));
    expect(overview).toContain('data-etat="failed"');

    // Le commerçant ne voit rien de technique.
    await as("b");
    // Un identifiant tiré au hasard peut contenir « 500 » (T80) : texte visible,
    // puis toute la page (attributs compris) sans ses identifiants.
    const merchantPage = await render(() => p.mesEcrans(noParams as never));
    expect(visible(merchantPage)).not.toMatch(/xibo|playlist|500|tâche/i);
    expect(withoutIds(merchantPage)).not.toMatch(/xibo|playlist|500|tâche/i);

    // Panne levée, « Réessayer » : une nouvelle tâche, aucun doublon dans Xibo.
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    await as("admin");
    expect(await attempt(async () => a.relancerPreparation(idle, await screenForm(screenId)))).toBe(
      `→ /admin/ecrans/${screenId}?demande=relance`,
    );
    const all = await prepareJobs(screenId);
    expect(all).toHaveLength(2);
    expect((await runUntilDone(all[1]!.id)).status).toBe("succeeded");
    const x = xiboFor(screenId);
    expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
    const folders = [...mock.state.folders.values()].filter((d) => d.text === `tevee-client-${f.ids.B}`);
    expect(folders).toHaveLength(1);
    expect(await render(() => p.screen(withId(screenId) as never))).toContain("Écran prêt");
  });

  it("double clic sur « Attribuer » (simultané puis répété) : une seule tâche", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    const a = await actions();
    const fd = await assignForm(screenId, f.ids.A, "Terrasse");
    const results = await Promise.all([attempt(() => a.attribuerEcran(idle, fd)), attempt(() => a.attribuerEcran(idle, fd))]);
    expect(results).toEqual([
      `→ /admin/ecrans/${screenId}?demande=attribution`,
      `→ /admin/ecrans/${screenId}?demande=attribution`,
    ]);
    // Troisième envoi du même formulaire, plus tard.
    expect(await attempt(() => a.attribuerEcran(idle, fd))).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    const all = await prepareJobs(screenId);
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe("pending");
    const assigns = await db().select().from(auditLog).where(eq(auditLog.action, "screen.assign"));
    expect(assigns).toHaveLength(1);
  });

  it("double clic sur « Réessayer » : une seule nouvelle tâche", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    await inject({ path: "/api/playlist", method: "POST", status: 500 });
    await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.A, "Vitrine")));
    await runUntilDone((await prepareJobs(screenId))[0]!.id);
    const fd = await screenForm(screenId);
    await Promise.all([attempt(() => a.relancerPreparation(idle, fd)), attempt(() => a.relancerPreparation(idle, fd))]);
    const all = await prepareJobs(screenId);
    expect(all.map((j) => j.status)).toEqual(["failed", "pending"]);
  });

  it("formulaire périmé (écran attribué entre-temps ailleurs) : refus lisible, rien ne change", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const stale = await assignForm(screenId, f.ids.B, "Four");
    await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.A, "Vitrine")));
    expect(await a.attribuerEcran(idle, stale)).toEqual({ status: "error", message: SCREEN_CHANGED_MEANWHILE });
    expect((await screenRow(screenId)).clientId).toBe(f.ids.A);
    expect(await prepareJobs(screenId)).toHaveLength(1);
  });

  it("changer de client puis retirer : tâches créées, écran déplacé ; nom obligatoire au changement", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.A, "Vitrine")));
    expect((await runUntilDone((await prepareJobs(screenId))[0]!.id)).status).toBe("succeeded");

    // Page du client : l'écran, avec « Gérer l'écran » et « Retirer du client ».
    const p = await pages();
    const clientPage = await render(() => p.client(withId(f.ids.A) as never));
    expect(clientPage).toContain("Vitrine");
    expect(clientPage).toContain("Retirer du client");
    expect(clientPage).toContain("<dialog");

    expect(await a.attribuerEcran(idle, await screenForm(screenId, { clientId: f.ids.B, nom: "  " }))).toEqual({
      status: "error",
      message: "Le nom de l'écran doit faire entre 1 et 100 caractères.",
    });
    expect(await attempt(async () => a.attribuerEcran(idle, await screenForm(screenId, { clientId: f.ids.B, nom: "Four" })))).toBe(
      `→ /admin/ecrans/${screenId}?demande=attribution`,
    );
    const afterChange = await screenRow(screenId);
    expect([afterChange.clientId, afterChange.name]).toEqual([f.ids.B, "Four"]);
    expect((await runUntilDone((await prepareJobs(screenId))[1]!.id)).status).toBe("succeeded");

    expect(await attempt(async () => a.retirerEcran(idle, await screenForm(screenId)))).toBe(
      `→ /admin/ecrans/${screenId}?demande=retrait`,
    );
    const released = await screenRow(screenId);
    expect(released.clientId).toBeNull();
    const [, , cleanup] = await prepareJobs(screenId);
    expect(cleanup).toMatchObject({ clientId: null, status: "pending" });
    const page = await render(() => p.screen(withId(screenId, { demande: "retrait" }) as never));
    expect(page).toContain("Retrait en cours");
    expect((await runUntilDone(cleanup!.id)).status).toBe("succeeded");
    expect(await render(() => p.screen(withId(screenId) as never))).toContain("Écran retiré et nettoyé");
    // De retour dans « Nouveaux écrans détectés ».
    expect(await render(() => p.overview(noParams as never))).toContain("Nouveaux écrans détectés (3)");
  });

  it("refus du moteur : écran encore dans une campagne → message clair, rien ne change", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.A, "Vitrine")));
    const [campaign] = await db()
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Happy hour", frequency: "daily", allDay: true, startDate: "2026-11-01", mode: "replace" })
      .returning();
    await db().insert(campaignScreens).values({ campaignId: campaign!.id, screenId });
    // T108a : le refus nomme la campagne (sans date de fin : elle bloque), avec un lien vers la fiche du client.
    const message =
      "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Happy hour. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.";
    const links = [
      {
        id: campaign!.id,
        href: `/admin/clients/${encodeURIComponent(f.ids.A)}`,
        label: "Fiche du client de la campagne «\u00a0Happy hour\u00a0»",
      },
    ];
    expect(await a.retirerEcran(idle, await screenForm(screenId))).toEqual({ status: "error", message, links });
    expect(await a.attribuerEcran(idle, await screenForm(screenId, { clientId: f.ids.B, nom: "Four" }))).toEqual({
      status: "error",
      message,
      links,
    });
    expect((await screenRow(screenId)).clientId).toBe(f.ids.A);
    expect(await prepareJobs(screenId)).toHaveLength(1);
  });

  it("refus du moteur : tâche en cours d'exécution → « réessayez dans une minute »", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    await attempt(async () => a.attribuerEcran(idle, await assignForm(screenId, f.ids.A, "Vitrine")));
    const [job] = await prepareJobs(screenId);
    await db().update(jobs).set({ status: "running" }).where(eq(jobs.id, job!.id));
    expect(await a.retirerEcran(idle, await screenForm(screenId))).toEqual({
      status: "error",
      message: "Une tâche sur cet écran est en cours dans Xibo\u00a0: réessayez dans une minute.",
    });
  });
});

// --- Clients et utilisateurs --------------------------------------------------------

describe("gestion des clients", () => {
  it("créer, désactiver, réactiver un client (tracé dans l'audit)", async () => {
    await as("admin");
    const a = await actions();
    expect(await a.creerClient(idle, form({ nom: "  ", ville: "" }))).toEqual({
      status: "error",
      message: "Le nom du client est obligatoire.",
    });
    const created = await attempt(() => a.creerClient(idle, form({ nom: "Institut Éclat", ville: "Asnières" })));
    const [row] = await db().select().from(clients).where(eq(clients.name, "Institut Éclat"));
    expect(created).toBe(`→ /admin/clients/${row!.id}?client=cree`);
    expect(row).toMatchObject({ city: "Asnières", active: true });

    const p = await pages();
    expect(await render(() => p.clientsList(noParams as never))).toContain("Institut Éclat");
    expect(await render(() => p.client(withId(row!.id, { client: "cree" }) as never))).toContain("Client créé.");

    expect(await attempt(() => a.desactiverClient(form({ clientId: row!.id })))).toBe(
      `→ /admin/clients/${row!.id}?client=desactive`,
    );
    expect((await db().select().from(clients).where(eq(clients.id, row!.id)))[0]!.active).toBe(false);
    const overview = await render(() => p.overview(noParams as never));
    expect(overview).not.toContain("Institut Éclat");
    const list = await render(() => p.clientsList(noParams as never));
    expect(list).toMatch(/Institut Éclat<span[^>]*>désactivé/);

    expect(await attempt(() => a.reactiverClient(form({ clientId: row!.id })))).toBe(
      `→ /admin/clients/${row!.id}?client=reactive`,
    );
    const audit = (await db().select().from(auditLog)).map((l) => l.action);
    expect(audit.filter((x) => x === "client.create")).toHaveLength(1);
    expect(audit.filter((x) => x === "client.update")).toHaveLength(2);
    expect(await attempt(() => a.desactiverClient(form({ clientId: "inconnu" })))).toBe(
      "→ /admin/clients?erreur=client-introuvable",
    );
  });

  it("client désactivé : ses utilisateurs sont déconnectés à la requête suivante", async () => {
    const clientHeaders = await f.login("b");
    await as("admin");
    await attempt(async () => (await actions()).desactiverClient(form({ clientId: f.ids.B })));
    expect(await f.service.getSession(clientHeaders)).toBeNull();
  });
});

describe("gestion des utilisateurs", () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : String(x))).join(" "));
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("mot de passe initial : affiché une fois, haché en base, jamais dans les journaux ni l'audit ; il permet de se connecter", async () => {
    await as("admin");
    const a = await actions();
    const result = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, email: " Serveur@Comptoir.example.com ", nom: "Sarah B." }),
    );
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error("non créé");
    const password = result.initialPassword;
    expect(password).toMatch(/^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){3}$/);
    expect(result.email).toBe("serveur@comptoir.example.com");

    const [user] = await db().select().from(users).where(eq(users.email, "serveur@comptoir.example.com"));
    expect(user).toMatchObject({ role: "client", clientId: f.ids.A, active: true, name: "Sarah B." });
    const [account] = await db().select().from(accounts).where(eq(accounts.userId, user!.id));
    expect(account!.password).toBeTruthy();
    expect(account!.password).not.toContain(password);

    // Jamais en clair : ni dans aucune table, ni dans les journaux, ni dans l'audit.
    const dump = JSON.stringify(
      await db().execute(sql`SELECT row_to_json(t)::text AS r FROM (
        SELECT * FROM users) t UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM accounts) t
        UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM audit_log) t
        UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM jobs) t
        UNION ALL SELECT row_to_json(t)::text FROM (SELECT * FROM alerts) t`),
    );
    expect(dump).not.toContain(password);
    expect(logged.join("\n")).not.toContain(password);
    const [entry] = await db().select().from(auditLog).where(eq(auditLog.targetId, user!.id));
    expect(entry).toMatchObject({ action: "user.create", clientId: f.ids.A, actorUserId: f.ids.admin });
    expect(entry!.details).toEqual({ email: "serveur@comptoir.example.com", role: "client", via: "admin" });

    // Affiché une seule fois : la page (rechargée) ne le contient pas.
    const page = await render(async () => (await pages()).client(withId(f.ids.A) as never));
    expect(page).toContain("Sarah B.");
    expect(page).not.toContain(password);

    // Le mot de passe permet de se connecter, comme client de ce commerce.
    const signIn = await f.service.signIn({ email: "serveur@comptoir.example.com", password, ip: "203.0.113.50" });
    expect(signIn).toMatchObject({ ok: true, home: "/ecrans" });
  });

  it("refus lisibles : e-mail déjà pris (casse comprise), e-mail invalide, client désactivé", async () => {
    await as("admin");
    const [before] = await db().select({ n: count() }).from(users);
    const a = await actions();
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.B, email: "GERANT@comptoir.example.com", nom: "X" }))).toEqual({
      status: "error",
      message: "Cette adresse e-mail est déjà utilisée par un autre compte.",
    });
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.B, email: "pas-un-email", nom: "X" }))).toEqual({
      status: "error",
      message: "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez.",
    });
    await db().update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.B, email: "nouveau@example.com", nom: "X" }))).toEqual({
      status: "error",
      message: "Ce client est désactivé\u00a0: réactivez-le avant d'ajouter un utilisateur.",
    });
    expect(await a.creerUtilisateur(idle, form({ clientId: "inconnu", email: "nouveau@example.com", nom: "X" }))).toEqual({
      status: "error",
      message: "Ce client est introuvable ou désactivé. Rechargez la page.",
    });
    const [n] = await db().select({ n: count() }).from(users);
    expect(n!.n).toBe(before!.n);
  });

  it("utilisateur désactivé : sa session existante est refusée à la requête suivante ; réactivé, il peut se reconnecter", async () => {
    const clientHeaders = await f.login("a");
    expect(await f.service.getSession(clientHeaders)).not.toBeNull();
    await as("admin");
    const a = await actions();
    expect(await attempt(() => a.desactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.userA })))).toBe(
      `→ /admin/clients/${f.ids.A}?utilisateur=desactive`,
    );
    // Requête suivante du client : refusée (et la page le renvoie vers /connexion).
    state.headers = clientHeaders;
    expect(await render(async () => (await pages()).mesEcrans(noParams as never))).toBe("→ /connexion");
    expect(await f.service.getSession(clientHeaders)).toBeNull();
    const [s] = await db().select({ n: count() }).from(sessions).where(eq(sessions.userId, f.ids.userA));
    expect(s!.n).toBe(0);
    expect((await f.service.signIn({ email: "gerant@comptoir.example.com", password: "gerant-a-mot-de-passe", ip: "203.0.113.60" })).ok).toBe(false);

    await as("admin");
    expect(await attempt(() => a.reactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.userA })))).toBe(
      `→ /admin/clients/${f.ids.A}?utilisateur=reactive`,
    );
    expect((await f.service.signIn({ email: "gerant@comptoir.example.com", password: "gerant-a-mot-de-passe", ip: "203.0.113.61" })).ok).toBe(true);
    const audit = await db().select().from(auditLog).where(eq(auditLog.action, "user.update"));
    expect(audit.map((l) => l.details)).toEqual([{ active: false }, { active: true }]);
  });

  it("un compte de l'équipe Tevee ne se désactive pas par cette voie", async () => {
    await as("admin");
    expect(
      await attempt(async () => (await actions()).desactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.admin }))),
    ).toBe(`→ /admin/clients/${f.ids.A}?erreur=utilisateur-introuvable`);
    expect((await db().select().from(users).where(eq(users.id, f.ids.admin)))[0]!.active).toBe(true);
  });
});

// --- Fuseau horaire -------------------------------------------------------------------

describe("dates en heure de Paris (changement d'heure d'octobre)", () => {
  it("dernier contact affiché en heure de Paris, l'instant exact dans <time dateTime>", async () => {
    await as("admin");
    const p = await pages();
    // 25/10/2026 : l'heure de 02:00 à 03:00 existe deux fois (02:30 heure d'été puis d'hiver).
    await db().update(screens).set({ lastSeenAt: new Date("2026-10-25T00:30:00Z") }).where(eq(screens.id, screenOf[1]!));
    await db().update(screens).set({ lastSeenAt: new Date("2026-10-25T01:30:00Z") }).where(eq(screens.id, screenOf[2]!));
    const summer = await render(() => p.screen(withId(screenOf[1]!) as never));
    const winter = await render(() => p.screen(withId(screenOf[2]!) as never));
    expect(summer).toContain('<time dateTime="2026-10-25T00:30:00.000Z">25/10/2026 02:30</time>');
    expect(winter).toContain('<time dateTime="2026-10-25T01:30:00.000Z">25/10/2026 02:30</time>');
    // Fin mars : 01:30 UTC = 03:30 heure d'été (02:00 → 03:00 n'existe pas).
    await db().update(screens).set({ lastSeenAt: new Date("2026-03-29T01:30:00Z") }).where(eq(screens.id, screenOf[3]!));
    expect(await render(() => p.screen(withId(screenOf[3]!) as never))).toContain("29/03/2026 03:30");
  });
});
