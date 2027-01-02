// T13b : page « Écarts avec Xibo » (/admin/ecarts) et action « Revérifier »,
// de bout en bout : page / action serveur → garde → session better-auth →
// base PGlite, puis worker (tâche « reconcile ») contre le Xibo simulé.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
// (Fichier rangé hors de src/app : il importe le Xibo simulé.)
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { ADMIN_MENU } from "@/components/espace-shell";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, restaurants, screens, sessions, users } from "@/server/db/schema";
import { formatParisDateTime } from "@/server/screens/format";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { reconcileScreens } from "./reconcile";
import { assignScreen } from "@/server/screens/assignment";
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

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const screenOf: Record<number, string> = {};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t13b-"));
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
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ active: true });
  mock.clearFaults();
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
});

// --- Outils -------------------------------------------------------------------

const db = () => f.handle.db;
const adminCtx = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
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

async function render(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  const result = await attempt(async () => page());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}

const idle = { status: "idle" } as const;
const reverifier = async (screenId: string) => {
  const { reverifierEcran } = await import("@/app/admin/gestion-actions");
  const fd = new FormData();
  fd.set("screenId", screenId);
  return attempt(() => reverifierEcran(idle, fd));
};

const reconcileJobs = () => db().select().from(jobs).where(eq(jobs.type, "reconcile"));

async function runAll(max = 20) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

/** Écran préparé pour un client (vraie tâche « prepare_screen » contre le Xibo simulé). */
async function prepared(xiboDisplayId: number, clientId: string, name: string) {
  const data = createDataAccess(db());
  await assignScreen(adminCtx(), screenOf[xiboDisplayId]!, clientId, name, { data, storageDir });
  await runAll();
  return (await db().select().from(screens).where(eq(screens.id, screenOf[xiboDisplayId]!)))[0]!;
}

/** Alerte d'écart insérée directement (comme l'écrit la réconciliation). */
async function driftAlert(screenId: string, clientId: string, kind: string, level: "critical" | "warning", createdAt: Date, extra: Record<string, unknown> = {}) {
  const [row] = await db()
    .insert(alerts)
    .values({
      clientId,
      type: "reconcile_drift",
      level,
      adminOnly: true,
      targetType: "reconcile",
      targetId: `${screenId}:${kind}`,
      details: { screenId, kind, key: kind, scope: "widgets", ...extra },
      message: `Écran : message technique ${kind} (n° 42)`,
      createdAt,
    })
    .returning();
  return row!;
}

/** Écran rangé chez un client (son premier restaurant), sans préparation dans Xibo. */
async function attach(screenId: string, clientId: string, name?: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, clientId)).orderBy(restaurants.createdAt);
  await db()
    .update(screens)
    .set({ clientId, restaurantId: r!.id, ...(name ? { name } : {}) })
    .where(eq(screens.id, screenId));
}

/** Contenu des cartes d'écran, dans l'ordre. */
const cards = (html: string) => html.split('data-testid="ecart-ecran"').slice(1);

// --- Page ---------------------------------------------------------------------

describe("page « Écarts avec Xibo »", () => {
  it("lien dans la navigation de l'espace admin", () => {
    expect(ADMIN_MENU.map((m) => m.href)).toContain("/admin/ecarts");
    expect(ADMIN_MENU.find((m) => m.href === "/admin/ecarts")!.label).toBe("Écarts avec Xibo");
  });

  it("état vide", async () => {
    await as("admin");
    const html = await render();
    expect(html).toContain("Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.");
    expect(cards(html)).toEqual([]);
  });

  it("regroupée par écran : où, quoi, niveau en texte, depuis quand (heure de Paris) ; critiques d'abord", async () => {
    await as("admin");
    const now = Date.now();
    const s1 = screenOf[1]!;
    const s2 = screenOf[2]!;
    await attach(s1, f.ids.A, "Vitrine");
    await attach(s2, f.ids.B, "Caisse");
    const old = new Date(now - 5 * 3_600_000);
    const recent = new Date(now - 2 * 3_600_000);
    await driftAlert(s1, f.ids.A, "widget_missing", "warning", old, { mediaName: "Promo.jpg", missing: 1, expectedCount: 1 });
    await driftAlert(s1, f.ids.A, "orphan_event", "warning", recent);
    await driftAlert(s2, f.ids.B, "always_event_missing", "critical", recent);
    // Une autre alerte (pas un écart) n'apparaît pas ici.
    await db().insert(alerts).values({ clientId: f.ids.A, type: "screen_offline", message: "hors ligne", targetType: "screen", targetId: s1 });

    const html = await render();
    expect(html).not.toContain("Aucun écart\u00a0: Xibo");
    const [first, second, third] = cards(html);
    expect(third).toBeUndefined();
    // Écran avec un écart critique d'abord, même si l'autre est plus ancien.
    expect(first).toContain("Caisse");
    expect(first).toContain("Client\u00a0: <span class=\"font-semibold\">Boulangerie Martin</span>");
    expect(first).toContain(`href="/admin/ecrans/${s2}"`);
    expect(first).toContain("Critique");
    expect(first).toContain("L'événement « toujours » de l'écran a disparu");
    expect(second).toContain("Vitrine");
    expect(second).toContain("Le Comptoir");
    expect(second).toContain("Le média «\u00a0Promo.jpg\u00a0» publié manque dans la playlist.");
    expect(second).toContain("Un événement inconnu de Tevee est programmé sur l'écran.");
    expect(second).not.toContain("Critique");
    expect(second.match(/Avertissement/g)).toHaveLength(2);
    expect(second).toContain(`<time dateTime="${old.toISOString()}">${formatParisDateTime(old)}</time> (heure de Paris) · depuis 5 h`);
    expect(second).toContain("depuis 2 h");
    // Détail technique repliable, et le bouton « Revérifier » par écran.
    expect(second).toContain("Détail technique");
    expect(second).toContain("message technique widget_missing (n° 42)");
    expect(second).toMatch(/<button type="submit"[^>]*>Revérifier<span class="sr-only">\u00a0: Vitrine<\/span><\/button>/);
    expect(html).not.toContain("hors ligne");
  });

  it("restaurant affiché quand le client en a plusieurs", async () => {
    await as("admin");
    const s1 = screenOf[1]!;
    const [second] = await db().insert(restaurants).values({ clientId: f.ids.A, name: "Opéra" }).returning();
    await db().update(screens).set({ clientId: f.ids.A, restaurantId: second!.id, name: "Vitrine" }).where(eq(screens.id, s1));
    await driftAlert(s1, f.ids.A, "orphan_event", "warning", new Date(Date.now() - 60_000));
    try {
      expect(await render()).toContain("restaurant « Opéra »");
    } finally {
      await attach(s1, f.ids.A);
      await db().delete(restaurants).where(eq(restaurants.id, second!.id));
    }
  });
});

// --- Revérifier : parcours complet -----------------------------------------------

describe("Revérifier depuis la page", () => {
  it("écart corrigé dans Xibo puis « Revérifier » → « Vérification demandée… », puis « aucun écart », alerte fermée", async () => {
    const s1 = await prepared(1, f.ids.A, "Vitrine");
    const always = [...mock.state.events.values()].find((e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!))!;
    mock.state.events.delete(always.eventId);
    await reconcileScreens(deps);
    await as("admin");
    let html = await render();
    expect(cards(html)).toHaveLength(1);
    expect(html).toContain("Critique");

    // Corrigé dans le Xibo simulé, puis double clic sur « Revérifier ».
    mock.state.events.set(always.eventId, always);
    expect(await reverifier(s1.id)).toEqual(idle);
    expect(await reverifier(s1.id)).toEqual(idle);
    expect(await reconcileJobs()).toHaveLength(1);
    html = await render();
    expect(html).toContain("Vérification demandée…");
    expect(html).not.toContain("Revérifié");
    // Bouton désactivé tant que la vérification n'est pas finie.
    expect(html).toMatch(/<button type="submit" disabled=""[^>]*>Revérifier/);

    const before = mock.requests().length;
    await runAll();
    expect(mock.requests().slice(before).filter((r) => r.method !== "GET")).toEqual([]);
    html = await render();
    expect(html).toContain("Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.");
    // Le résultat reste visible sur la carte de l'écran.
    expect(html).toMatch(/Revérifié (à|hier à) \d{2}:\d{2}\u00a0: aucun écart\./);
    expect(html).toContain("Aucun écart ouvert sur cet écran.");
    const open = await db().select().from(alerts).where(eq(alerts.resolved, false));
    expect(open).toEqual([]);
  });

  it("Xibo en erreur → « Vérification impossible », l'écart reste affiché", async () => {
    const s1 = await prepared(1, f.ids.A, "Vitrine");
    mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(deps);
    await as("admin");
    expect(await reverifier(s1.id)).toEqual(idle);
    mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    await runAll();
    mock.clearFaults();
    const html = await render();
    expect(html).toContain("Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.");
    expect(html).toContain("La mise en page plein écran de l'écran a disparu de Xibo.");
  });
});

// --- Accès ---------------------------------------------------------------------

describe("accès : page et action réservées à l'équipe Tevee", () => {
  async function restrictB() {
    const [rB] = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    await createDataAccess(db()).users.setRestaurantAccess(adminCtx(), f.ids.userB, { limited: true, restaurantIds: [rB!.id] });
  }

  it.each([
    ["anonyme", "→ /connexion", "→ /connexion"],
    ["commerçant", "404", "404"],
    ["gérant (compte limité à un restaurant)", "404", "404"],
    ["admin dans l'espace d'un client", "→ /ecrans", "404"],
    ["admin désactivé", "→ /connexion", "→ /connexion"],
  ] as const)("%s : page %s, action %s, aucune tâche", async (who, pageResult, actionResult) => {
    const s1 = screenOf[1]!;
    await attach(s1, f.ids.A);
    await driftAlert(s1, f.ids.A, "orphan_event", "warning", new Date());
    if (who === "commerçant") await as("a");
    else if (who === "gérant (compte limité à un restaurant)") {
      await restrictB();
      await as("b");
    } else if (who === "admin dans l'espace d'un client") await asAdminIn(f.ids.A);
    else if (who === "admin désactivé") {
      await as("admin");
      await db().update(users).set({ active: false }).where(eq(users.id, f.ids.admin));
    } else await as("anonyme");

    expect(await render()).toBe(pageResult);
    // Écran de son propre client, puis d'un autre client.
    expect(await reverifier(s1)).toBe(actionResult);
    expect(await reverifier(screenOf[2]!)).toBe(actionResult);
    expect(await reconcileJobs()).toEqual([]);
    if (who === "gérant (compte limité à un restaurant)") {
      await createDataAccess(db()).users.setRestaurantAccess(adminCtx(), f.ids.userB, { limited: false, restaurantIds: [] });
    }
  });

  it("admin : identifiant forgé, mal formé ou inconnu → message « introuvable », aucune tâche", async () => {
    await as("admin");
    for (const bad of ["inconnu", "", "a\u0000b", "x".repeat(400), `${screenOf[1]}' OR '1'='1`]) {
      expect(await reverifier(bad)).toEqual({ status: "error", message: "Cet écran est introuvable. Rechargez la page." });
    }
    expect(await reconcileJobs()).toEqual([]);
  });

  it("admin : tâche créée pour le client actuel de l'écran, tracée dans le journal d'audit", async () => {
    const s1 = screenOf[1]!;
    await attach(s1, f.ids.B);
    await as("admin");
    expect(await reverifier(s1)).toEqual(idle);
    const [j] = await reconcileJobs();
    expect(j).toMatchObject({ clientId: f.ids.B, createdByRole: "admin", status: "pending", payload: { screenId: s1 } });
    const audit = await db()
      .select()
      .from(auditLog)
      .where(sql`${auditLog.action} = 'job.create' AND ${auditLog.targetId} = ${j!.id}`);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: f.ids.admin, clientId: f.ids.B, actingAsClientId: null });
  });
});
