// QA T07b : page Médiathèque, actions et « Débloquer » — cas limites
// (0 / 1 / 100 médias, noms piégés, recherche avec caractères spéciaux,
// erreurs de tâches piégées, isolation admin dans l'espace d'un autre client).
// Même banc que mediatheque.test.tsx (seuls next/headers, next/navigation et
// next/cache sont simulés).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";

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
  usePathname: () => "/mediatheque",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { mediaA: "", mediaA2: "", mediaB: "", screenA: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-mediatheque-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  const [a] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Menu du midi", type: "image", sizeBytes: 420_000, mimeType: "image/png", xiboMediaId: 11 })
    .returning();
  const [a2] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Happy hour", type: "video", sizeBytes: 18_500_000, mimeType: "video/mp4", durationMs: 15_000 })
    .returning();
  const [mb] = await db
    .insert(media)
    .values({ clientId: f.ids.B, name: "Croissants secrets", type: "image", sizeBytes: 350_000, mimeType: "image/png" })
    .returning();
  const [screenA] = await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 }).returning();
  Object.assign(ids, { mediaA: a!.id, mediaA2: a2!.id, mediaB: mb!.id, screenA: screenA!.id });
  await mkdir(path.join(storageDir, "media"), { recursive: true });
  await writeFile(path.join(storageDir, "media", `${a!.id}.png`), Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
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

async function outcome(run: () => unknown): Promise<string> {
  try {
    const result = await run();
    return result ? renderToStaticMarkup(result as ReactElement) : "";
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

const page = async (q?: string) => {
  const { default: MediathequePage } = await import("./page");
  return outcome(() => MediathequePage({ searchParams: Promise.resolve(q === undefined ? {} : { q }) } as never));
};

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}


const { eq } = await import("drizzle-orm");

/** Texte visible (balises retirées) d'un rendu HTML. */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
/** Jargon qui ne doit jamais apparaître dans la page d'un commerçant. */
const JARGON = /xibo|\/api\/(?!medias\/)|\bHTTP\b|\b(?:500|502|503|404)\b|ECONN|TypeError|stack|undefined/i;

async function addJob(values: Partial<typeof jobs.$inferInsert> & { payload: Record<string, unknown> }) {
  await f.handle.db.insert(jobs).values({ type: "upload_media", clientId: f.ids.A, status: "failed", createdByRole: "client", ...values });
}

describe("QA page : nombre de médias", () => {
  it("0 média : état vide ; 1 média : « 1 média » au singulier", async () => {
    await as("a");
    await f.handle.db.delete(media).where(eq(media.clientId, f.ids.A));
    let html = await page();
    expect(html).toContain("Votre médiathèque est vide");
    expect(visibleText(html)).toMatch(/\b0 média\b/);
    await f.handle.db.insert(media).values({ clientId: f.ids.A, name: "Seul", type: "image", sizeBytes: 1, mimeType: "image/png" });
    html = await page();
    expect(visibleText(html)).toMatch(/\b1 média\b(?!s)/);
    expect(html.match(/data-testid="carte-media"/g)).toHaveLength(1);
  });

  it("100 médias : 100 cartes, toutes du client A, rendu en moins de 5 s", async () => {
    await f.handle.db.insert(media).values(
      Array.from({ length: 98 }, (_, i) => ({ clientId: f.ids.A, name: `Média ${i}`, type: "image" as const, sizeBytes: 1000 + i, mimeType: "image/png" })),
    );
    await as("a");
    const start = Date.now();
    const html = await page();
    expect(Date.now() - start).toBeLessThan(5000);
    expect(html.match(/data-testid="carte-media"/g)).toHaveLength(100);
    expect(visibleText(html)).toMatch(/\b100 médias\b/);
    expect(html).not.toContain("Croissants secrets");
  });
});

describe("QA page : noms et erreurs piégés", () => {
  it("nom avec balises et nom très long sans espace : échappés, coupure de mot permise", async () => {
    const long = "A".repeat(120);
    await f.handle.db.insert(media).values([
      { clientId: f.ids.A, name: '<img src=x onerror="alert(1)">', type: "image", sizeBytes: 1, mimeType: "image/png" },
      { clientId: f.ids.A, name: long, type: "image", sizeBytes: 1, mimeType: "image/png" },
    ]);
    await as("a");
    const html = await page();
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    // La carte du nom long autorise la coupure (pas de défilement horizontal).
    expect(html).toMatch(new RegExp(`<h2 class="[^"]*break-words[^"]*">${long}</h2>`));
  });

  it("tâches en échec aux messages piégés : la page du commerçant ne montre ni Xibo, ni chemin d'API, ni code, ni script", async () => {
    const traps = [
      "Xibo a répondu 500 sur POST /api/library (https://cms.interne.example.com/api/library)",
      "<script>alert(document.cookie)</script>",
      "TypeError: Cannot read properties of undefined\n    at /app/src/worker/jobs/media.ts:12",
    ];
    await addJob({ payload: { mediaId: ids.mediaA2 }, error: traps[0] });
    const [m3] = await f.handle.db
      .insert(media)
      .values({ clientId: f.ids.A, name: "Trois", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 99 })
      .returning();
    await addJob({ type: "delete_media", payload: { mediaId: m3!.id }, error: traps[1] });
    const [m4] = await f.handle.db
      .insert(media)
      .values({ clientId: f.ids.A, name: "Quatre", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 98, deletingAt: new Date() })
      .returning();
    await addJob({ type: "delete_media", payload: { mediaId: m4!.id }, error: traps[2] });

    await as("a");
    const html = await page();
    expect(visibleText(html)).not.toMatch(JARGON);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("Détail technique");
    expect(html.match(/Échec de l&#x27;envoi/g)).toHaveLength(1);
    expect(html.match(/Échec de la suppression/g)).toHaveLength(2);
    // L'équipe Tevee, dans l'espace : détail visible mais échappé.
    await asAdminIn(f.ids.A);
    const admin = await page();
    expect(admin).toContain("Détail technique (équipe Tevee)");
    expect(admin).not.toContain("<script>alert");
    expect(admin).toContain("&lt;script&gt;alert(document.cookie)&lt;/script&gt;");
  });

  it("boutons selon l'état : échec d'envoi → Réessayer + Supprimer ; échec de suppression → Réessayer la suppression seulement", async () => {
    await addJob({ payload: { mediaId: ids.mediaA2 }, error: "x" });
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.mediaA));
    await addJob({ type: "delete_media", payload: { mediaId: ids.mediaA }, error: "y" });
    await as("a");
    const html = await page();
    const cards = html.split('data-testid="carte-media"').slice(1);
    const card = (name: string) => cards.find((c) => c.includes(`>${name}</h2>`))!;
    expect(card("Happy hour")).toMatch(/>Réessayer</);
    expect(card("Happy hour")).toMatch(/>Supprimer</);
    expect(card("Menu du midi")).toContain("Réessayer la suppression");
    expect(card("Menu du midi")).not.toMatch(/>Supprimer</);
  });
});

describe("QA page : recherche", () => {
  beforeEach(async () => {
    await f.handle.db.insert(media).values([
      { clientId: f.ids.A, name: "Promo 50%", type: "image", sizeBytes: 1, mimeType: "image/png" },
      { clientId: f.ids.A, name: "promo_ete", type: "image", sizeBytes: 1, mimeType: "image/png" },
      { clientId: f.ids.A, name: "L'apéro", type: "image", sizeBytes: 1, mimeType: "image/png" },
      { clientId: f.ids.A, name: "Café 🍰", type: "image", sizeBytes: 1, mimeType: "image/png" },
    ]);
    await as("a");
  });
  const names = (html: string) => [...html.matchAll(/<h2 class="[^"]*">([^<]*)<\/h2>/g)].map((m) => m[1]).sort();

  it.each([
    ["%", ["Promo 50%"]],
    ["_", ["promo_ete"]],
    ["'", ["L&#x27;apéro"]],
    ["' OR '1'='1", []],
    ["\\", []],
    ["🍰", ["Café 🍰"]],
    ["%%%_", []],
    ["a\u0000p", ["Happy hour", "L&#x27;apéro"]],
  ])("q = %j", async (q, expected) => {
    const html = await page(q);
    expect(names(html)).toEqual(expected);
  });

  it("recherche avec balise : écho échappé dans « Aucun média ne correspond »", async () => {
    const html = await page('"><script>alert(1)</script>');
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("Aucun média ne correspond");
  });

  it("recherche très longue (10 000 caractères) : pas d'erreur", async () => {
    const html = await page("x".repeat(10_000));
    expect(html).toContain("Aucun média ne correspond");
  });

  it("paramètre q répété (tableau) : ignoré, pas d'erreur", async () => {
    const { default: MediathequePage } = await import("./page");
    const html = await outcome(() => MediathequePage({ searchParams: Promise.resolve({ q: ["a", "b"] }) } as never));
    expect(html.match(/data-testid="carte-media"/g)!.length).toBeGreaterThan(3);
  });

  it("la recherche ne montre jamais les médias de B (même avec % qui correspond à tout)", async () => {
    const html = await page("%");
    expect(html).not.toContain("Croissants secrets");
    const all = await page("Croissants");
    expect(all).toContain("Aucun média ne correspond");
  });
});

describe("QA actions : isolation et espace", () => {
  const actions = () => import("./actions");

  it("admin dans l'espace de B : ni Réessayer ni Supprimer (Réessayer la suppression) sur le média de A", async () => {
    const { supprimerMedia, reessayerEnvoi } = await actions();
    await addJob({ payload: { mediaId: ids.mediaA2 }, error: "x" });
    await asAdminIn(f.ids.B);
    for (const action of [supprimerMedia, reessayerEnvoi]) {
      for (const espaceClientId of [f.ids.B, f.ids.A]) {
        const r = await action({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId }));
        expect(r.status).toBe("error");
      }
    }
    const active = (await f.handle.db.select().from(jobs)).filter((j) => j.status !== "failed");
    expect(active).toHaveLength(0);
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, ids.mediaA2));
    expect(row!.deletingAt).toBeNull();
  });

  it("client A, identifiant piégé ou absent : « introuvable », jamais d'erreur serveur", async () => {
    const { supprimerMedia, reessayerEnvoi } = await actions();
    await as("a");
    for (const action of [supprimerMedia, reessayerEnvoi]) {
      for (const mediaId of ["", "../x", "' OR 1=1 --", "a\u0000b", "x".repeat(5000), ids.mediaB]) {
        const r = await action({ status: "idle" }, form({ mediaId, espaceClientId: f.ids.A }));
        expect(r).toMatchObject({ status: "error", message: expect.stringContaining("introuvable") });
      }
      // Sans champ mediaId du tout.
      const r = await action({ status: "idle" }, form({ espaceClientId: f.ids.A }));
      expect(r.status).toBe("error");
    }
    expect(await f.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("espace absent du formulaire : refus « autre onglet »", async () => {
    const { supprimerMedia } = await actions();
    await as("a");
    const r = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA2 }));
    expect(r).toMatchObject({ status: "error", message: expect.stringContaining("autre onglet") });
    expect(await f.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("supprimer deux fois de suite (double clic) : une seule tâche, le 2e reçoit un message clair", async () => {
    const { supprimerMedia } = await actions();
    await as("a");
    const [r1, r2] = await Promise.all([
      supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.A })),
      supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.A })),
    ]);
    expect([r1.status, r2.status]).toContain("ok");
    for (const r of [r1, r2]) if (r.status === "error") expect(visibleText(r.message)).not.toMatch(JARGON);
    expect((await f.handle.db.select().from(jobs)).filter((j) => j.type === "delete_media")).toHaveLength(1);
  });
});

describe("QA admin : « Débloquer »", () => {
  it("tâche de suppression encore active : refus « suppression en cours », l'état reste", async () => {
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.mediaA));
    await addJob({ type: "delete_media", payload: { mediaId: ids.mediaA }, status: "running", error: null });
    await as("admin");
    const { default: AdminPage } = await import("@/app/admin/page");
    // Pas listé tant que la tâche est active.
    const html = await outcome(() => AdminPage({ searchParams: Promise.resolve({}) } as never));
    expect(html).not.toContain("Médias bloqués en suppression");
    const { debloquerMedia } = await import("@/app/admin/actions");
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("→ /admin?erreur=suppression-active");
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, ids.mediaA));
    expect(row!.deletingAt).not.toBeNull();
    const shown = await outcome(() => AdminPage({ searchParams: Promise.resolve({ erreur: "suppression-active" }) } as never));
    expect(shown).toContain("Une suppression de ce média est en cours");
  });

  it("client B : 404 ; admin dans l'espace de B : renvoyé ; média inconnu ou piégé : « n'existe plus »", async () => {
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.mediaA));
    await addJob({ type: "delete_media", payload: { mediaId: ids.mediaA }, error: "Xibo ne répond pas." });
    const { debloquerMedia } = await import("@/app/admin/actions");
    await as("b");
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("404");
    await asAdminIn(f.ids.B);
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("→ /ecrans");
    await as("anonyme");
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("→ /connexion");
    await as("admin");
    for (const mediaId of ["", "../x", "00000000-0000-4000-8000-0000000000ff", "x".repeat(3000)]) {
      expect(await outcome(() => debloquerMedia(form({ mediaId })))).toBe("→ /admin?erreur=media-introuvable");
    }
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, ids.mediaA));
    expect(row!.deletingAt).not.toBeNull();
  });

  it("liste admin : nom piégé et erreur technique échappés", async () => {
    await f.handle.db.update(media).set({ deletingAt: new Date(), name: "<b>gras</b>" }).where(eq(media.id, ids.mediaA));
    await addJob({ type: "delete_media", payload: { mediaId: ids.mediaA }, error: "<script>alert(1)</script>" });
    await as("admin");
    const { default: AdminPage } = await import("@/app/admin/page");
    const html = await outcome(() => AdminPage({ searchParams: Promise.resolve({}) } as never));
    expect(html).toContain("Médias bloqués en suppression");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<b>gras</b>");
  });
});
