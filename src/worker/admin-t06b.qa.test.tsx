// T06b — tests QA (tour 1) : cas limites de l'interface admin.
// Mêmes conditions que admin-t06b.test.tsx : page / action serveur → garde →
// session better-auth → base PGlite, puis worker contre le Xibo simulé. Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés.
//
// Couvre : envois simultanés entre deux admins (attribution, changement de
// client, retrait, « Réessayer »), formulaires périmés, pannes Xibo (500,
// délai dépassé au résultat incertain, jeton expiré) et leur affichage,
// entrées invalides (nom d'écran / de client / d'utilisateur / e-mail),
// paramètres d'URL inattendus, mot de passe initial dans TOUTES les tables,
// sessions des utilisateurs désactivés, admin dans l'espace d'un client
// désactivé, dates de Paris dans le suivi, rien de technique côté commerçant.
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
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaigns, clients, jobs, screens, sessions, users } from "@/server/db/schema";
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
const screenOf: Record<number, string> = {};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t06b-qa-"));
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    // Délai court : la panne « délai dépassé » ne ralentit pas la suite.
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 400 }),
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
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
});

afterEach(async () => {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
  vi.restoreAllMocks();
});

// --- Outils -------------------------------------------------------------------

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}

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
  monEcran: (await import("@/app/(client)/ecrans/[id]/page")).default,
});
const noParams = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
const withId = (id: string, search: Record<string, string | string[]> = {}) => ({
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

async function runUntilDone(jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const [current] = await db().select().from(jobs).where(eq(jobs.id, jobId));
    if (current!.status === "succeeded" || current!.status === "failed") return current!;
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return (await db().select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
}

function xiboFor(screenId: string) {
  const s = mock.state;
  const name = screenObjectName(screenId);
  const groups = [...s.displayGroups.values()].filter((g) => g.displayGroup === name);
  const playlists = [...s.playlists.values()].filter((p) => p.name === name);
  const playlistIds = playlists.map((p) => p.playlistId);
  const layouts = [...s.layouts.values()].filter((l) => l.sourceType === "playlist" && playlistIds.includes(l.sourceId));
  const groupIds = groups.map((g) => g.displayGroupId);
  const events = [...s.events.values()].filter((e) => e.displayGroupIds.some((g) => groupIds.includes(g)));
  return [groups.length, playlists.length, layouts.length, events.length];
}

async function control(command: Record<string, unknown>) {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
  expect(r.ok).toBe(true);
}

/** Formulaire tel que la page le rend (état de l'écran au moment de l'affichage). */
async function shownForm(screenId: string, extra: Record<string, string> = {}) {
  const row = await screenRow(screenId);
  const [latest] = (await prepareJobs(screenId)).reverse();
  return form({ screenId, attenduClientId: row.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra });
}

/** Attribue l'écran au client et exécute la préparation jusqu'au bout. */
async function assignedAndReady(screenId: string, clientId: string, nom: string) {
  const a = await actions();
  expect(await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId, nom })))).toBe(
    `→ /admin/ecrans/${screenId}?demande=attribution`,
  );
  const [latest] = (await prepareJobs(screenId)).reverse();
  expect((await runUntilDone(latest!.id)).status).toBe("succeeded");
}

/** Invariant : la dernière tâche de l'écran vise le client actuel de l'écran. */
async function expectJobMatchesOwner(screenId: string) {
  const row = await screenRow(screenId);
  const [latest] = (await prepareJobs(screenId)).reverse();
  expect(latest!.clientId).toBe(row.clientId);
  const active = (await prepareJobs(screenId)).filter((j) => ["pending", "running", "waiting"].includes(j.status));
  expect(active.length).toBeLessThanOrEqual(1);
}

// --- Envois simultanés et formulaires périmés -------------------------------------

describe("deux admins en même temps, formulaires périmés", () => {
  it("deux admins attribuent le même écran détecté à deux clients différents en même temps : un seul gagne", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const fdA = await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" });
    const fdB = await shownForm(screenId, { clientId: f.ids.B, nom: "Four" });
    const results = await Promise.all([attempt(() => a.attribuerEcran(idle, fdA)), attempt(() => a.attribuerEcran(idle, fdB))]);
    const ok = results.filter((r) => r === `→ /admin/ecrans/${screenId}?demande=attribution`);
    const refused = results.filter((r) => typeof r === "object");
    expect(ok).toHaveLength(1);
    expect(refused).toEqual([{ status: "error", message: SCREEN_CHANGED_MEANWHILE }]);
    expect(await prepareJobs(screenId)).toHaveLength(1);
    await expectJobMatchesOwner(screenId);
    const row = await screenRow(screenId);
    expect(row.name).toBe(row.clientId === f.ids.A ? "Vitrine" : "Four");
  });

  it("double clic sur « Changer de client » : une seule tâche, au bon client", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Vitrine");
    const a = await actions();
    const fd = await shownForm(screenId, { clientId: f.ids.B, nom: "Four" });
    await Promise.all([attempt(() => a.attribuerEcran(idle, fd)), attempt(() => a.attribuerEcran(idle, fd))]);
    expect(await attempt(() => a.attribuerEcran(idle, fd))).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    const all = await prepareJobs(screenId);
    expect(all.map((j) => [j.clientId, j.status])).toEqual([
      [f.ids.A, "succeeded"],
      [f.ids.B, "pending"],
    ]);
    expect((await screenRow(screenId)).clientId).toBe(f.ids.B);
  });

  it("double clic sur « Oui, retirer l'écran » : une seule tâche de nettoyage", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Terrasse");
    const a = await actions();
    const fd = await shownForm(screenId);
    const results = await Promise.all([attempt(() => a.retirerEcran(idle, fd)), attempt(() => a.retirerEcran(idle, fd))]);
    expect(results).toEqual([`→ /admin/ecrans/${screenId}?demande=retrait`, `→ /admin/ecrans/${screenId}?demande=retrait`]);
    const all = await prepareJobs(screenId);
    expect(all.map((j) => [j.clientId, j.status])).toEqual([
      [f.ids.A, "succeeded"],
      [null, "pending"],
    ]);
  });

  it("« Retirer » et « Changer de client » envoyés en même temps depuis le même affichage : un seul s'applique", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Vitrine");
    const a = await actions();
    const remove = await shownForm(screenId);
    const change = await shownForm(screenId, { clientId: f.ids.B, nom: "Four" });
    const results = await Promise.all([attempt(() => a.retirerEcran(idle, remove)), attempt(() => a.attribuerEcran(idle, change))]);
    expect(results.filter((r) => typeof r === "object")).toEqual([{ status: "error", message: SCREEN_CHANGED_MEANWHILE }]);
    expect(await prepareJobs(screenId)).toHaveLength(2);
    await expectJobMatchesOwner(screenId);
  });

  it("« Réessayer » périmé : un autre admin a changé l'écran de client entre-temps → aucune relance pour l'ancien client", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    await control({ type: "http", path: "/api/playlist", method: "POST", status: 500 });
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" })));
    expect((await runUntilDone((await prepareJobs(screenId))[0]!.id)).status).toBe("failed");
    // Formulaire « Réessayer » affiché pour le client A (préparation en échec)…
    const staleRetry = await shownForm(screenId);
    // … pendant qu'un autre admin passe l'écran au client B.
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.B, nom: "Four" })));
    await attempt(() => a.relancerPreparation(idle, staleRetry));
    expect((await screenRow(screenId)).clientId).toBe(f.ids.B);
    const all = await prepareJobs(screenId);
    expect(all.filter((j) => j.clientId === f.ids.A && j.status !== "failed")).toEqual([]);
    expect(all.filter((j) => j.status === "pending")).toHaveLength(1);
    await expectJobMatchesOwner(screenId);
  });

  it("« Réessayer » renvoyé après une relance déjà réussie : refus lisible, pas de nouvelle tâche", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    await control({ type: "http", path: "/api/playlist", method: "POST", status: 500 });
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" })));
    await runUntilDone((await prepareJobs(screenId))[0]!.id);
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    const retry = await shownForm(screenId);
    await attempt(() => a.relancerPreparation(idle, retry));
    expect((await runUntilDone((await prepareJobs(screenId))[1]!.id)).status).toBe("succeeded");
    expect(await a.relancerPreparation(idle, retry)).toEqual({ status: "error", message: SCREEN_CHANGED_MEANWHILE });
    expect(await prepareJobs(screenId)).toHaveLength(2);
  });

  it("formulaire forgé sans les champs « attendu… » : traité comme « écran non attribué, sans tâche » (pas de contournement)", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Vitrine");
    const a = await actions();
    expect(await a.attribuerEcran(idle, form({ screenId, clientId: f.ids.B, nom: "Four" }))).toEqual({
      status: "error",
      message: SCREEN_CHANGED_MEANWHILE,
    });
    expect(await a.retirerEcran(idle, form({ screenId }))).toEqual({ status: "error", message: SCREEN_CHANGED_MEANWHILE });
    expect((await screenRow(screenId)).clientId).toBe(f.ids.A);
  });
});

// --- Entrées invalides --------------------------------------------------------------

describe("entrées invalides : refus lisibles, jamais une page d'erreur", () => {
  it("attribution : nom vide, trop long (101), 100 caractères acceptés ; client vide, inconnu, malformé ; écran inconnu", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const nameError = { status: "error", message: "Le nom de l'écran doit faire entre 1 et 100 caractères." };
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "" }))).toEqual(nameError);
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "x".repeat(101) }))).toEqual(nameError);
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: "", nom: "Vitrine" }))).toEqual({
      status: "error",
      message: "Choisissez un client.",
    });
    const unknownClient = { status: "error", message: "Ce client est introuvable ou désactivé. Rechargez la page." };
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: "inconnu", nom: "Vitrine" }))).toEqual(unknownClient);
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: "x".repeat(5000), nom: "Vitrine" }))).toEqual(
      unknownClient,
    );
    expect(await a.attribuerEcran(idle, form({ screenId: "inconnu", clientId: f.ids.A, nom: "V", attenduClientId: "", attenduTacheId: "" }))).toEqual({
      status: "error",
      message: "Cet écran est introuvable. Rechargez la page.",
    });
    expect(await prepareJobs(screenId)).toEqual([]);
    expect((await screenRow(screenId)).clientId).toBeNull();
    // 100 caractères : accepté.
    const long = "é".repeat(100);
    expect(await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: ` ${long} ` })))).toBe(
      `→ /admin/ecrans/${screenId}?demande=attribution`,
    );
    expect((await screenRow(screenId)).name).toBe(long);
  });

  it("attribution : identifiant de client avec un caractère nul (formulaire forgé) → refus lisible", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    expect(await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: "a\u0000b", nom: "Vitrine" })))).toEqual({
      status: "error",
      message: "Ce client est introuvable ou désactivé. Rechargez la page.",
    });
    expect(await prepareJobs(screenId)).toEqual([]);
  });

  it("attribution : nom d'écran avec un caractère nul → refus lisible (comme pour un nom de client)", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const result = await attempt(async () =>
      a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vit\u0000rine" })),
    ).catch((e: Error) => `PAGE D'ERREUR : ${e.message.split("\n")[0]}`);
    expect(result).toMatchObject({ status: "error" });
    expect(await prepareJobs(screenId)).toEqual([]);
    expect((await screenRow(screenId)).clientId).toBeNull();
  });

  it("client : nom trop long, caractères de contrôle, ville trop longue, ville vide → null", async () => {
    await as("admin");
    const a = await actions();
    const [before] = await db().select({ n: count() }).from(clients);
    expect(await a.creerClient(idle, form({ nom: "x".repeat(101), ville: "" }))).toEqual({
      status: "error",
      message: "Le nom du client\u00a0: 100 caractères au plus.",
    });
    expect(await a.creerClient(idle, form({ nom: "Bar\u0000", ville: "" }))).toMatchObject({ status: "error" });
    expect(await a.creerClient(idle, form({ nom: "Bar", ville: "v".repeat(101) }))).toEqual({
      status: "error",
      message: "La ville\u00a0: 100 caractères au plus.",
    });
    expect(await a.creerClient(idle, new FormData())).toEqual({ status: "error", message: "Le nom du client est obligatoire." });
    const [after] = await db().select({ n: count() }).from(clients);
    expect(after!.n).toBe(before!.n);
    const created = await attempt(() => a.creerClient(idle, form({ nom: "  Bar des Sports  ", ville: "   " })));
    expect(created).toMatch(/^→ \/admin\/clients\/[^?]+\?client=cree$/);
    const [row] = await db().select().from(clients).where(eq(clients.name, "Bar des Sports"));
    expect(row!.city).toBeNull();
  });

  it("utilisateur : nom vide / trop long, e-mail trop long ou avec caractère nul → refus lisibles, rien n'est créé", async () => {
    await as("admin");
    const a = await actions();
    const [before] = await db().select({ n: count() }).from(users);
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: "x@example.com", nom: "   " }))).toEqual({
      status: "error",
      message: "Le nom doit faire entre 1 et 100 caractères.",
    });
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: "x@example.com", nom: "n".repeat(101) }))).toMatchObject({
      status: "error",
    });
    expect(
      await a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: `${"a".repeat(250)}@example.com`, nom: "X" })),
    ).toEqual({ status: "error", message: "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez." });
    const outcomes: Record<string, unknown> = {};
    for (const [label, email, nom] of [
      ["e-mail avec caractère nul", "x\u0000y@example.com", "X"],
      ["nom avec caractère nul", "xy@example.com", "Sa\u0000rah"],
    ] as const) {
      outcomes[label] = await attempt(() => a.creerUtilisateur(idle, form({ clientId: f.ids.A, email, nom })))
        .then((r) => (typeof r === "object" ? r.status : r))
        .catch((e: Error) => `PAGE D'ERREUR : ${e.message.split("\n")[0]}`);
    }
    expect(outcomes).toEqual({ "e-mail avec caractère nul": "error", "nom avec caractère nul": "error" });
    const [after] = await db().select({ n: count() }).from(users);
    expect(after!.n).toBe(before!.n);
  });

  it("utilisateur : même e-mail (casse différente) envoyé deux fois en même temps → un seul compte, refus lisible pour l'autre", async () => {
    await as("admin");
    const a = await actions();
    const results = await Promise.all([
      a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: "Double@Example.com", nom: "Un" })),
      a.creerUtilisateur(idle, form({ clientId: f.ids.B, email: "double@example.COM", nom: "Deux" })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["created", "error"]);
    expect(results.find((r) => r.status === "error")).toEqual({
      status: "error",
      message: "Cette adresse e-mail est déjà utilisée par un autre compte.",
    });
    const rows = await db().select().from(users).where(sql`lower(${users.email}) = 'double@example.com'`);
    expect(rows).toHaveLength(1);
    await db().delete(users).where(eq(users.id, rows[0]!.id));
  });

  it("paramètres d'URL répétés ou inattendus (?q=a&q=b, ?demande=…) : pages rendues sans erreur ni message forgé", async () => {
    await as("admin");
    const p = await pages();
    const overview = await render(() =>
      p.overview({ params: Promise.resolve({}), searchParams: Promise.resolve({ q: ["a", "b"], erreur: ["x", "y"] }) } as never),
    );
    expect(overview).toContain("Vue d'ensemble");
    const screen = await render(() =>
      p.screen(withId(screenOf[1]!, { demande: ["attribution", "retrait"] }) as never),
    );
    expect(screen).not.toContain("Préparation en cours\u00a0: l'écran est attribué");
    expect(await render(() => p.screen(withId(screenOf[1]!, { demande: "__proto__" }) as never))).not.toContain('role="status"');
    const client = await render(() =>
      p.client(withId(f.ids.A, { client: "toString", utilisateur: ["desactive"], erreur: "constructor" }) as never),
    );
    expect(client).toContain("Le Comptoir");
    expect(client).not.toContain('role="alert"');
    expect(client).not.toContain('role="status"');
    expect(await render(() => p.clientsList({ params: Promise.resolve({}), searchParams: Promise.resolve({ erreur: "hasOwnProperty" }) } as never))).not.toContain(
      'role="alert"',
    );
  });
});

// --- Pannes Xibo pendant la préparation -------------------------------------------------

describe("pannes Xibo pendant la préparation : suivi honnête", () => {
  it("délai dépassé (résultat incertain) : « Préparation en cours », nouvel essai, puis aucun doublon dans Xibo", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    // Xibo crée la playlist mais répond trop tard (délai > 400 ms) : résultat incertain.
    await control({ type: "http", path: "/api/playlist", method: "POST", delayMs: 1500, times: 1, afterHandler: true });
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" })));
    const [job] = await prepareJobs(screenId);
    expect(await runNextJob(deps, JOB_HANDLERS)).toBeTruthy();
    const afterFirst = (await prepareJobs(screenId))[0]!;
    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.attempts).toBe(1);

    const p = await pages();
    const page = await render(() => p.screen(withId(screenId) as never));
    expect(page).toContain('data-etat="retrying"');
    expect(page).toContain("Préparation en cours");
    expect(page).toContain("nouvel essai prévu");
    expect(page).not.toContain("Écran prêt");
    expect(page).not.toMatch(/<button[^>]*>Réessayer/);
    // Le commerçant : l'écran apparaît, sans rien de technique.
    await as("a");
    const mes = await render(() => p.mesEcrans(noParams as never));
    expect(mes).toContain("Vitrine");
    expect(mes).not.toMatch(/xibo|playlist|layout|tâche|incertain|essai|tevee-ecran/i);
    const detail = await render(() => p.monEcran(withId(screenId) as never));
    expect(detail).not.toMatch(/xibo|playlist|layout|tâche|incertain|essai|tevee-ecran|préparation/i);

    // Attendre que la réponse tardive ait bien été traitée par le Xibo simulé.
    await new Promise((r) => setTimeout(r, 1600));
    expect((await runUntilDone(job!.id)).status).toBe("succeeded");
    expect(xiboFor(screenId)).toEqual([1, 1, 1, 1]);
    await as("admin");
    expect(await render(() => p.screen(withId(screenId) as never))).toContain("Écran prêt");
  });

  it("jeton expiré au milieu de la préparation : la tâche se réauthentifie et réussit", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    const a = await actions();
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.B, nom: "Four" })));
    // La synchro du beforeEach a obtenu un jeton : on le fait expirer.
    await control({ type: "expireTokens" });
    const [job] = await prepareJobs(screenId);
    expect((await runUntilDone(job!.id)).status).toBe("succeeded");
    expect(xiboFor(screenId)).toEqual([1, 1, 1, 1]);
  });

  it("Xibo injoignable (réseau coupé) jusqu'à l'échec définitif : échec lisible + « Réessayer », vue d'ensemble signalée", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    await control({ type: "http", path: "/api/*", network: true });
    await attempt(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Caisse" })));
    const failed = await runUntilDone((await prepareJobs(screenId))[0]!.id);
    expect(failed.status).toBe("failed");
    const p = await pages();
    const page = await render(() => p.screen(withId(screenId) as never));
    expect(page).toContain("La préparation a échoué");
    expect(page).toMatch(/<button[^>]*type="submit"[^>]*>Réessayer/);
    expect(page).not.toContain("Écran prêt");
    const overview = await render(() => p.overview(noParams as never));
    expect(overview).toContain("Préparations en cours ou en échec");
    expect(overview).toContain("Caisse");
    // Page du client (admin) : état de la préparation affiché.
    expect(await render(() => p.client(withId(f.ids.A) as never))).toContain("La préparation a échoué");
    // Côté commerçant : rien de technique.
    await as("a");
    expect(await render(() => p.mesEcrans(noParams as never))).not.toMatch(/xibo|échou|tâche|réessayer|injoignable/i);
  });
});

// --- Mot de passe initial, sessions -------------------------------------------------------

describe("mot de passe initial et sessions", () => {
  it("mot de passe initial absent de TOUTES les tables de la base (y compris celles de better-auth)", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    }
    await as("admin");
    const a = await actions();
    const result = await a.creerUtilisateur(idle, form({ clientId: f.ids.B, email: "mitron@martin.example.com", nom: "Mitron" }));
    if (result.status !== "created") throw new Error(JSON.stringify(result));
    const password = result.initialPassword;
    // Et après une première connexion avec ce mot de passe.
    expect((await f.service.signIn({ email: "mitron@martin.example.com", password, ip: "203.0.113.70" })).ok).toBe(true);
    const tables = (await db().execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )) as unknown as { rows: { table_name: string }[] };
    expect(tables.rows.length).toBeGreaterThan(5);
    for (const { table_name } of tables.rows) {
      const dump = JSON.stringify(await db().execute(sql.raw(`SELECT row_to_json(t)::text AS r FROM "${table_name}" t`)));
      expect(dump, table_name).not.toContain(password);
      // Ni une partie reconnaissable (un groupe de 5 caractères).
      for (const part of password.split("-")) expect(dump, `${table_name} (${part})`).not.toContain(part);
    }
    expect(logged.join("\n")).not.toContain(password);
    await db().delete(users).where(eq(users.email, "mitron@martin.example.com"));
  });

  it("utilisateur désactivé : TOUTES ses sessions (deux appareils) sont refusées", async () => {
    const phone = await f.login("a", "203.0.113.80");
    const laptop = await f.login("a", "203.0.113.81");
    await as("admin");
    await attempt(async () => (await actions()).desactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.userA })));
    expect(await f.service.getSession(phone)).toBeNull();
    expect(await f.service.getSession(laptop)).toBeNull();
  });

  it("client désactivé : un admin qui était dans son espace en sort ; ses utilisateurs ne peuvent plus se connecter ; attribution refusée", async () => {
    // Admin n° 1 dans l'espace du client A.
    const inside = await f.login("admin", "203.0.113.90");
    const { getAuthService } = await import("@/server/auth/next");
    await getAuthService().openClientSpace((await getAuthService().getSession(inside))!, f.ids.A);
    expect((await getAuthService().getSession(inside))!.actingAs).toBe(true);
    // Admin n° 2 désactive le client A.
    await as("admin");
    const a = await actions();
    expect(await attempt(() => a.desactiverClient(form({ clientId: f.ids.A })))).toBe(`→ /admin/clients/${f.ids.A}?client=desactive`);
    const after = await getAuthService().getSession(inside);
    expect(after).not.toBeNull();
    expect(after!.actingAs).toBe(false);
    // Connexion d'un utilisateur du client désactivé : refusée.
    expect((await f.service.signIn({ email: "gerant@comptoir.example.com", password: "gerant-a-mot-de-passe", ip: "203.0.113.91" })).ok).toBe(
      false,
    );
    // « Changer de client » vers A (désactivé) depuis un formulaire affiché avant : refusé.
    const screenId = screenOf[1]!;
    expect(await a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" }))).toEqual({
      status: "error",
      message: "Ce client est désactivé\u00a0: réactivez-le avant de lui attribuer un écran.",
    });
    // Nouvel utilisateur pour le client désactivé : refusé.
    expect(await a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: "nouveau@comptoir.example.com", nom: "N" }))).toMatchObject({
      status: "error",
    });
    // Page du client désactivé : pas de « Ouvrir son espace », pas de « Nouvel utilisateur ».
    const page = await render(async () => (await pages()).client(withId(f.ids.A) as never));
    expect(page).toContain("Client désactivé");
    expect(page).toContain("Réactiver le client");
    expect(page).not.toContain("Ouvrir son espace");
    expect(page).not.toContain("Nouvel utilisateur");
  });

  it("désactiver un utilisateur d'un AUTRE client via un formulaire forgé : retour sur la page du bon client", async () => {
    await as("admin");
    const a = await actions();
    expect(await attempt(() => a.desactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.userB })))).toBe(
      `→ /admin/clients/${f.ids.B}?utilisateur=desactive`,
    );
    expect(await attempt(() => a.desactiverUtilisateur(form({ clientId: f.ids.A, userId: "a\u0000b" })))).toBe(
      `→ /admin/clients/${f.ids.A}?erreur=utilisateur-introuvable`,
    );
  });
});

// --- Dates, interface ------------------------------------------------------------------------

describe("dates de Paris et interface", () => {
  it("suivi : création et fin de tâche en heure de Paris autour du changement d'heure de mars", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Vitrine");
    const [job] = await prepareJobs(screenId);
    await db()
      .update(jobs)
      .set({ createdAt: new Date("2026-03-29T00:59:00Z"), finishedAt: new Date("2026-03-29T01:00:00Z") })
      .where(eq(jobs.id, job!.id));
    const page = await render(async () => (await pages()).screen(withId(screenId) as never));
    // 00:59 UTC = 01:59 (hiver) ; 01:00 UTC = 03:00 (été) : 02:xx n'existe pas.
    expect(page).toContain('<time dateTime="2026-03-29T00:59:00.000Z">29/03/2026 01:59</time>');
    expect(page).toContain('<time dateTime="2026-03-29T01:00:00.000Z">29/03/2026 03:00</time>');
    // Minuit à Paris : 23:00 UTC la veille en hiver.
    await db().update(jobs).set({ finishedAt: new Date("2026-12-31T23:00:00Z") }).where(eq(jobs.id, job!.id));
    expect(await render(async () => (await pages()).screen(withId(screenId) as never))).toContain("01/01/2027 00:00");
  });

  it("boutons et liens des pages admin : vrais <button>/<a> d'au moins 44 px ; chaque champ a son <label>", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Vitrine");
    const p = await pages();
    const htmls = {
      overview: await render(() => p.overview(noParams as never)),
      clients: await render(() => p.clientsList(noParams as never)),
      client: await render(() => p.client(withId(f.ids.A) as never)),
      screenAssigned: await render(() => p.screen(withId(screenId) as never)),
      screenFree: await render(() => p.screen(withId(screenOf[2]!) as never)),
    };
    for (const [name, html] of Object.entries(htmls)) {
      for (const tag of html.match(/<button\b[^>]*>/g) ?? []) {
        expect(tag, `${name} : ${tag}`).toMatch(/min-h-(11|12|\[44px\])/);
      }
      for (const tag of html.match(/<(input|select|textarea)\b[^>]*>/g) ?? []) {
        if (/type="hidden"/.test(tag)) continue;
        const id = /\bid="([^"]+)"/.exec(tag)?.[1];
        expect(id, `${name} : champ sans id ${tag}`).toBeTruthy();
        expect(html, `${name} : pas de <label for> pour ${tag}`).toContain(`for="${id}"`);
        expect(tag, `${name} : ${tag}`).toMatch(/min-h-(11|12|\[44px\])/);
      }
      // Aucun élément cliquable factice.
      expect(html, name).not.toMatch(/<(div|span)[^>]*onClick/i);
    }
  });
});
