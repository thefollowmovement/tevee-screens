// T05b : page « Mes écrans », page provisoire « Modifier », action « Rafraîchir
// la capture » et route de l'image de capture, de bout en bout :
// page → garde → session better-auth → base PGlite remplie par le worker
// (synchro contre le Xibo simulé). Seuls `next/headers` et `next/navigation`
// sont simulés.
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { syncScreens } from "@/worker/sync";
import {
  CAPTURE_ALREADY,
  CAPTURE_NOT_FOUND,
  CAPTURE_REQUESTED,
  CAPTURE_REQUESTED_OFFLINE,
  type CaptureState,
} from "./(client)/ecrans/capture-messages";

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

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const ids = { vitrine: "", terrasse: "", caisse: "", reserve: "", ecranB: "" };
const previousStorageDir = process.env.STORAGE_DIR;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 30 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-ecrans-"));
  process.env.STORAGE_DIR = storageDir;
  const { db } = f.handle;
  // Écrans du Xibo simulé : 1 en ligne et à jour, 2 hors ligne (3 h), 3 en téléchargement.
  const insert = async (clientId: string, name: string, xiboDisplayId: number) =>
    (await db.insert(screens).values({ clientId, name, xiboDisplayId }).returning())[0]!.id;
  ids.vitrine = await insert(f.ids.A, "Vitrine", 1);
  ids.terrasse = await insert(f.ids.A, "Terrasse", 2);
  ids.caisse = await insert(f.ids.A, "Caisse", 3);
  ids.reserve = await insert(f.ids.A, "Réserve", 90); // jamais vu par Xibo
  ids.ecranB = await insert(f.ids.B, "Four à pain", 91);
  const [m1, m2] = await db
    .insert(media)
    .values([
      { clientId: f.ids.A, name: "Café", type: "image", sizeBytes: 1000, mimeType: "image/png" },
      { clientId: f.ids.A, name: "Menu", type: "image", sizeBytes: 1000, mimeType: "image/png" },
    ])
    .returning();
  await db.insert(screenItems).values([
    { screenId: ids.vitrine, mediaId: m1!.id, position: 0, durationSeconds: 10 },
    { screenId: ids.vitrine, mediaId: m2!.id, position: 1, durationSeconds: 10 },
  ]);

  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: "exemple", retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 2000, screenshotPollMs: 20 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  // État des écrans écrit par le worker, comme en production.
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
});

afterAll(async () => {
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
  if (previousStorageDir === undefined) delete process.env.STORAGE_DIR;
  else process.env.STORAGE_DIR = previousStorageDir;
});

beforeEach(async () => {
  state.headers = new Headers();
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

/** HTML rendu (entités décodées), « → url » pour une redirection, « 404 ». */
async function outcome(run: () => unknown): Promise<string> {
  try {
    const result = await run();
    return renderToStaticMarkup(result as ReactElement)
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

async function ecrans() {
  const { default: Page } = await import("./(client)/ecrans/page");
  return outcome(() => Page());
}
async function ecran(id: string) {
  const { default: Page } = await import("./(client)/ecrans/[id]/page");
  return outcome(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }));
}
async function capture(id: string) {
  const { GET } = await import("./(client)/ecrans/[id]/capture/route");
  return GET(new Request(`http://localhost/ecrans/${id}/capture`), { params: Promise.resolve({ id }) });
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
const voyants = (html: string) =>
  [...html.matchAll(/data-testid="voyant" data-etat="(\w+)"[^>]*>(?:<[^>]+>)*(?:<\/\w+>)*([^<]+)</g)].map((m) => [m[1], m[2]]);
const screenJobs = () => f.handle.db.select().from(jobs);

describe("page « Mes écrans » : états remplis par le worker", () => {
  it("client A : en-tête, voyants avec texte, ce qui passe, dernier contact, boutons", async () => {
    await as("a");
    const html = await ecrans();
    expect(html).toMatch(/<h1[^>]*>Mes écrans<\/h1>/);
    expect(html).toContain("4 écrans · 1 à jour · 2 hors ligne");
    expect(voyants(html)).toEqual([
      ["downloading", "Téléchargement"], // Caisse
      ["offline", "Hors ligne"], // Réserve (jamais vue)
      ["offline", "Hors ligne"], // Terrasse
      ["online", "En ligne · à jour"], // Vitrine
    ]);
    expect(html).toContain("Diffuse 2 éléments");
    expect(html.match(/Rien pour l'instant/g)).toHaveLength(3);
    expect(html).toContain("Dernier contact : jamais");
    expect(html).toContain("Dernier contact : à l'instant");
    expect(html).toContain("Dernier contact : il y a 3 h");
    expect(html).toMatch(/<a[^>]*href="\/diffusion-express"[^>]*>[\s\S]*Diffuser une promo maintenant<\/a>/);
    for (const id of [ids.vitrine, ids.terrasse, ids.caisse, ids.reserve]) {
      expect(html).toContain(`href="/ecrans/${id}"`);
    }
    expect(html.match(/<button[^>]*type="submit"[^>]*aria-label="Rafraîchir la capture de l'écran/g)).toHaveLength(4);
    expect(html).toContain("Pas encore de capture");
    expect(html).toContain("Aujourd'hui sur vos écrans");
    expect(html).toContain("Rien de programmé aujourd'hui");
  });

  it("un bandeau d'alerte par écran hors ligne, avec une durée lisible", async () => {
    await as("a");
    const html = await ecrans();
    const alerts = [...html.matchAll(/data-testid="alerte-hors-ligne"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) =>
      m[1]!.replace(/<[^>]+>/g, ""),
    );
    expect(alerts).toEqual([
      "L'écran « Réserve » ne répond pas — vérifiez qu'il est allumé et connecté. L'équipe Tevee est prévenue.",
      "L'écran « Terrasse » ne répond plus depuis 3 h — vérifiez qu'il est allumé et connecté. L'équipe Tevee est prévenue.",
    ]);
    expect(html.match(/role="alert"/g)).toHaveLength(2);
  });

  it("seuil des 10 minutes : en ligne à 10 min pile, hors ligne à 10 min et 1 s ; jamais vu = hors ligne", async () => {
    const { db } = f.handle;
    const [vitrine] = await db.select().from(screens).where(eq(screens.id, ids.vitrine));
    const t = vitrine!.lastSeenAt!.getTime();
    const ctxA = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
    const data = createDataAccess(db);
    const at = async (ms: number) => {
      const o = await loadScreensOverview(ctxA, new Date(t + ms), { data, offlineAfterMinutes: 10 });
      return new Map(o.screens.map((s) => [s.name, s]));
    };
    expect((await at(10 * 60_000)).get("Vitrine")).toMatchObject({ state: "online", offlineFor: null });
    const later = await at(10 * 60_000 + 1_000);
    expect(later.get("Vitrine")).toMatchObject({ state: "offline", stateLabel: "Hors ligne", offlineFor: "10 min", lastContact: "il y a 10 min" });
    expect(later.get("Réserve")).toMatchObject({ state: "offline", offlineFor: null, lastContact: "jamais" });
    expect((await at(0)).get("Caisse")).toMatchObject({ state: "downloading", stateLabel: "Téléchargement" });
  });

  it("écran introuvable dans Xibo : « Indisponible », pas de jargon Xibo", async () => {
    const { db } = f.handle;
    await db.update(screens).set({ xiboMissingAt: new Date() }).where(eq(screens.id, ids.reserve));
    try {
      await as("a");
      const html = await ecrans();
      expect(voyants(html)).toContainEqual(["missing", "Indisponible"]);
      expect(html).not.toContain("Xibo");
    } finally {
      await db.update(screens).set({ xiboMissingAt: null }).where(eq(screens.id, ids.reserve));
    }
  });

  it("état vide", async () => {
    const { db } = f.handle;
    await db.update(screens).set({ clientId: null }).where(eq(screens.id, ids.ecranB));
    try {
      await as("b");
      const html = await ecrans();
      expect(html).toContain("Aucun écran pour l'instant — l'équipe Tevee les ajoute pour vous.");
      expect(html).toContain("0 écran · 0 à jour · 0 hors ligne");
      expect(html).not.toContain('data-testid="carte-ecran"');
    } finally {
      await db.update(screens).set({ clientId: f.ids.B }).where(eq(screens.id, ids.ecranB));
    }
  });

  it("mobile : une colonne sous 640 px, zones cliquables d'au moins 44 px", async () => {
    await as("a");
    const html = await ecrans();
    expect(html).toContain("grid-cols-1 gap-5 sm:grid-cols-2");
    const actions = [...html.matchAll(/<(?:a|button)\b[^>]*>/g)]
      .map((m) => m[0])
      .filter((tag) => tag.includes('href="/ecrans/') || tag.includes("Rafraîchir") || tag.includes("diffusion-express"));
    // 4 « Modifier » + 4 « Rafraîchir la capture » + « Diffuser une promo
    // maintenant » + le lien « Diffusion express » du menu.
    expect(actions).toHaveLength(10);
    for (const tag of actions) expect(tag).toMatch(/class="[^"]*\bmin-h-1[12]\b/);
  });
});

describe("isolation des clients", () => {
  it("chaque client ne voit que ses écrans", async () => {
    await as("a");
    const a = await ecrans();
    expect(a).not.toContain("Four à pain");
    expect(a).not.toContain(ids.ecranB);
    await as("b");
    const b = await ecrans();
    expect(b).toContain("Four à pain");
    expect(b).toContain("1 écran · 0 à jour · 1 hors ligne");
    for (const name of ["Vitrine", "Terrasse", "Caisse", "Réserve"]) expect(b).not.toContain(name);
  });

  it("admin dans l'espace de A : seulement les écrans de A (avec le bandeau) ; dans B : seulement B", async () => {
    await asAdminIn(f.ids.A);
    const a = await ecrans();
    expect(a).toContain('data-testid="bandeau-espace"');
    expect(a).toContain("4 écrans");
    expect(a).not.toContain("Four à pain");
    await asAdminIn(f.ids.B);
    const b = await ecrans();
    expect(b).toContain("Four à pain");
    expect(b).not.toContain("Vitrine");
  });

  it("/ecrans/[id] : son écran → page ; écran d'un autre client ou inconnu → 404", async () => {
    await as("a");
    expect(await ecran(ids.vitrine)).toContain("Modifier l'écran « Vitrine »");
    expect(await ecran(ids.ecranB)).toBe("404");
    expect(await ecran("id-inconnu")).toBe("404");
    await as("b");
    expect(await ecran(ids.vitrine)).toBe("404");
    await asAdminIn(f.ids.A);
    expect(await ecran(ids.ecranB)).toBe("404");
    expect(await ecran(ids.vitrine)).toContain("Vitrine");
  });

  it("non connecté : pages → /connexion, image → 404, action → /connexion", async () => {
    await as("anonyme");
    expect(await ecrans()).toBe("→ /connexion");
    expect(await ecran(ids.vitrine)).toBe("→ /connexion");
    expect((await capture(ids.vitrine)).status).toBe(404);
    expect(await rafraichir(ids.vitrine, f.ids.A)).toBe("→ /connexion");
    expect(await screenJobs()).toHaveLength(0);
  });

  it("admin hors espace : renvoyé vers /admin (page et action)", async () => {
    await as("admin");
    expect(await ecrans()).toBe("→ /admin");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toBe("→ /admin");
  });
});

describe("action « Rafraîchir la capture »", () => {
  it("crée une tâche de capture via la garde, retour visible ; un 2e clic → « déjà demandée »", async () => {
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toEqual({ status: "requested", message: CAPTURE_REQUESTED });
    expect(await rafraichir(ids.vitrine, f.ids.A)).toEqual({ status: "already", message: CAPTURE_ALREADY });
    const rows = await screenJobs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "screenshot",
      status: "pending",
      clientId: f.ids.A,
      createdByRole: "client",
      payload: { screenId: ids.vitrine },
    });
  });

  it("écran hors ligne : le message dit que la capture attendra la reconnexion", async () => {
    await as("a");
    expect(await rafraichir(ids.terrasse, f.ids.A)).toEqual({ status: "requested", message: CAPTURE_REQUESTED_OFFLINE });
  });

  it("deux demandes simultanées : une seule tâche créée", async () => {
    await as("a");
    const results = await Promise.all([rafraichir(ids.caisse, f.ids.A), rafraichir(ids.caisse, f.ids.A)]);
    const statuses = results.map((r) => (typeof r === "string" ? r : r.status)).sort();
    expect(statuses).toEqual(["already", "requested"]);
    expect(await screenJobs()).toHaveLength(1);
  });

  it("écran d'un autre client : refusé « introuvable », aucune tâche créée", async () => {
    await as("a");
    expect(await rafraichir(ids.ecranB, f.ids.A)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    expect(await rafraichir("", f.ids.A)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    await asAdminIn(f.ids.A);
    expect(await rafraichir(ids.ecranB, f.ids.A)).toEqual({ status: "error", message: CAPTURE_NOT_FOUND });
    expect(await screenJobs()).toHaveLength(0);
  });

  it("espace changé dans un autre onglet : refusé, aucune tâche", async () => {
    await asAdminIn(f.ids.B);
    const r = await rafraichir(ids.ecranB, f.ids.A);
    expect(r).toMatchObject({ status: "error", message: "Vous avez changé d'espace dans un autre onglet. Rechargez la page." });
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.B)).toMatchObject({ status: "error" });
    expect(await screenJobs()).toHaveLength(0);
  });

  it("admin dans l'espace de A : tâche au nom de A, créée par l'équipe Tevee", async () => {
    await asAdminIn(f.ids.A);
    expect(await rafraichir(ids.vitrine, f.ids.A)).toEqual({ status: "requested", message: CAPTURE_REQUESTED });
    expect((await screenJobs())[0]).toMatchObject({ clientId: f.ids.A, createdByRole: "admin" });
  });
});

describe("capture de bout en bout et image servie", () => {
  it("demandée par le client → exécutée par le worker → affichée dans la carte → image servie au seul client A", async () => {
    await as("a");
    expect(await rafraichir(ids.vitrine, f.ids.A)).toMatchObject({ status: "requested" });
    expect(await runNextJob(deps, JOB_HANDLERS)).toBe(true);
    const [job] = await screenJobs();
    expect(job).toMatchObject({ status: "succeeded" });
    const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, ids.vitrine));
    expect(row!.lastScreenshotPath).toMatch(/^screenshots\//);

    const html = await ecrans();
    const v = row!.lastScreenshotAt!.getTime();
    expect(html).toContain(`src="/ecrans/${ids.vitrine}/capture?v=${v}"`);
    expect(html).toContain('alt="Dernière capture de l\'écran Vitrine"');
    expect(html).toMatch(/Capture de \d{2}:\d{2}/);

    const ok = await capture(ids.vitrine);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("cache-control")).toMatch(/^private/);
    const bytes = new Uint8Array(await ok.arrayBuffer());
    expect(String.fromCharCode(...bytes.subarray(1, 4))).toBe("PNG");

    await as("b");
    expect((await capture(ids.vitrine)).status).toBe(404);
    await asAdminIn(f.ids.B);
    expect((await capture(ids.vitrine)).status).toBe(404);
    await asAdminIn(f.ids.A);
    expect((await capture(ids.vitrine)).status).toBe(200);
  });

  it("chemin hors format, fichier absent ou qui n'est pas une image : 404", async () => {
    const { db } = f.handle;
    await writeFile(path.join(storageDir, "secret.png"), "\x89PNG\r\n\x1a\n secret");
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const fake = "screenshots/00000000-0000-4000-8000-000000000000.png";
    await writeFile(path.join(storageDir, fake), "<html>pas une image</html>");
    await as("a");
    for (const p of ["../secret.png", "secret.png", "/etc/passwd", "screenshots/../secret.png", fake, "screenshots/11111111-1111-4111-8111-111111111111.png"]) {
      await db.update(screens).set({ lastScreenshotPath: p, lastScreenshotAt: new Date() }).where(eq(screens.id, ids.caisse));
      const r = await capture(ids.caisse);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }
    // Chemin invalide en base : la page n'affiche pas d'image cassée.
    await db.update(screens).set({ lastScreenshotPath: "../secret.png" }).where(eq(screens.id, ids.caisse));
    expect(await ecrans()).not.toContain(`/ecrans/${ids.caisse}/capture`);
    await db.update(screens).set({ lastScreenshotPath: null, lastScreenshotAt: null }).where(eq(screens.id, ids.caisse));
  });
});
