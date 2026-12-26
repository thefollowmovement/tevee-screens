// T07b : page Médiathèque, actions serveur et routes de fichiers, de bout en
// bout (page → garde → session better-auth → base PGlite). Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
import { formatAddedOn, formatDuration, formatSize } from "./format";
import { precheck } from "./import-zone";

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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-mediatheque-"));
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

describe("page /mediatheque", () => {
  it("non connecté : redirigé vers /connexion ; admin sans espace : /admin", async () => {
    expect(await page()).toBe("→ /connexion");
    await as("admin");
    expect(await page()).toBe("→ /admin");
  });

  it("client A : ses médias seulement, avec type, taille, durée, date et état ; jamais ceux de B", async () => {
    await as("a");
    const html = await page();
    expect(html).toContain("<h1");
    expect(html).toContain("Menu du midi");
    expect(html).toContain("Happy hour");
    expect(html).not.toContain("Croissants secrets");
    expect(html).not.toContain(ids.mediaB);
    expect(html).toContain("Image · 410 Ko");
    expect(html).toContain("Vidéo · 0:15 · 17,6 Mo");
    expect(html).toContain("Ajouté le ");
    expect(html).toContain("Prêt");
    expect(html).toContain("Pas encore envoyé vers les écrans");
    // Import : vrai <label> relié à un <input type="file" multiple accept=…>.
    expect(html).toMatch(/<input[^>]*type="file"[^>]*multiple=""[^>]*accept="image\/jpeg,[^"]*video\/mp4/);
    expect(html).toMatch(/<label[^>]*for="[^"]+"[^>]*>Choisir des fichiers<\/label>/);
    // Recherche : vrai formulaire GET avec étiquette.
    expect(html).toMatch(/<label[^>]*for="recherche-media"[^>]*>Rechercher un média<\/label>/);
    // Vignette : image d'origine par notre route protégée (pas de vignette encore).
    expect(html).toContain(`/api/medias/${ids.mediaA}/fichier`);
    // Vidéo sans vignette : une icône, pas de lien vers un fichier.
    expect(html).not.toContain(`/api/medias/${ids.mediaA2}/`);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Envoyer vers les écrans/);
    // Pas de jargon Xibo pour le commerçant.
    expect(html).not.toMatch(/xibo|layout|widget|display group/i);
    // Pas de bandeau pour un client.
    expect(html).not.toContain("bandeau-espace");
  });

  it("image dont le fichier manque : icône, pas d'image cassée", async () => {
    await rm(path.join(storageDir, "media", `${ids.mediaA}.png`));
    await as("a");
    expect(await page()).not.toContain(`/api/medias/${ids.mediaA}/fichier`);
  });

  it("admin dans l'espace de A : bandeau, médias de A seulement", async () => {
    await asAdminIn(f.ids.A);
    const html = await page();
    expect(html).toContain("bandeau-espace");
    expect(html).toContain("Menu du midi");
    expect(html).not.toContain("Croissants secrets");
  });

  it("recherche par nom (paramètre d'URL q), message si rien ne correspond, état vide", async () => {
    await as("a");
    const found = await page("MIDI");
    expect(found).toContain("Menu du midi");
    expect(found).not.toContain("Happy hour");
    expect(found).toContain("Voir tous les médias");
    const none = await page("introuvable");
    expect(none).toContain("Aucun média ne correspond à « introuvable »");
    // B ne trouve pas le média de A en cherchant son nom.
    await as("b");
    expect(await page("Menu")).not.toContain("Menu du midi");
    await f.handle.db.delete(media);
    expect(await page()).toContain("Votre médiathèque est vide");
  });

  it("états : envoi en cours, échec de l'envoi (message générique), suppression en cours / en échec", async () => {
    const { db } = f.handle;
    await db.insert(jobs).values({
      type: "upload_media",
      clientId: f.ids.A,
      payload: { mediaId: ids.mediaA2 },
      status: "failed",
      error: "Xibo est en erreur (code 500) sur POST /api/library.",
      createdByRole: "client",
    });
    await as("a");
    let html = await page();
    expect(html).toContain("Échec de l&#x27;envoi\u00a0: Le serveur des écrans n&#x27;a pas répondu correctement.");
    expect(html).not.toMatch(/code 500|\/api\/library|Xibo/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Réessayer/);
    expect(html).not.toContain("Détail technique");

    // L'équipe Tevee voit le détail technique.
    await asAdminIn(f.ids.A);
    expect(await page()).toContain("Détail technique (équipe Tevee)");

    await db.insert(jobs).values({
      type: "upload_media",
      clientId: f.ids.A,
      payload: { mediaId: ids.mediaA2 },
      status: "pending",
      createdByRole: "client",
    });
    await as("a");
    html = await page();
    expect(html).toContain("Envoi vers les écrans…");

    const { eq } = await import("drizzle-orm");
    await db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.mediaA));
    await db.insert(jobs).values({
      type: "delete_media",
      clientId: f.ids.A,
      payload: { mediaId: ids.mediaA },
      status: "running",
      createdByRole: "client",
    });
    expect(await page()).toContain("Suppression en cours…");
    await db.update(jobs).set({ status: "failed", error: "Xibo ne répond pas." }).where(eq(jobs.type, "delete_media"));
    html = await page();
    expect(html).toContain("Échec de la suppression\u00a0: ");
    expect(html).toContain("Réessayer la suppression");
    expect(html).not.toContain("Xibo ne répond pas");
  });
});

describe("actions : supprimer, réessayer", () => {
  const actions = () => import("./actions");

  it("supprimer : demande créée (tâche de suppression) pour un média libre", async () => {
    const { supprimerMedia } = await actions();
    await as("a");
    const result = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.A }));
    expect(result.status).toBe("ok");
    const rows = await f.handle.db.select().from(jobs);
    expect(rows).toMatchObject([{ type: "delete_media", clientId: f.ids.A, payload: { mediaId: ids.mediaA2 } }]);
  });

  it("supprimer un média utilisé : refus avec la liste des endroits, rien n'est créé", async () => {
    const { supprimerMedia } = await actions();
    await f.handle.db.insert(screenItems).values({ screenId: ids.screenA, mediaId: ids.mediaA, position: 0 });
    await as("a");
    const result = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA, espaceClientId: f.ids.A }));
    expect(result).toEqual({
      status: "error",
      message: expect.stringContaining("encore utilisé"),
      places: ["L'écran « Vitrine »"],
    });
    expect(await f.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("isolation : B ne supprime pas et ne réessaie pas le média de A (« introuvable »), rien n'est créé", async () => {
    const { supprimerMedia, reessayerEnvoi } = await actions();
    await as("b");
    for (const action of [supprimerMedia, reessayerEnvoi]) {
      const result = await action({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.B }));
      expect(result).toMatchObject({ status: "error", message: expect.stringContaining("introuvable") });
      // Même en prétendant être dans l'espace de A.
      const forged = await action({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.A }));
      expect(forged.status).toBe("error");
    }
    await asAdminIn(f.ids.B);
    const admin = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.B }));
    expect(admin).toMatchObject({ status: "error", message: expect.stringContaining("introuvable") });
    expect(await f.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("réessayer l'envoi : nouvelle tâche ; espace changé dans un autre onglet : refus", async () => {
    const { reessayerEnvoi } = await actions();
    await as("a");
    const other = await reessayerEnvoi({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.B }));
    expect(other).toMatchObject({ status: "error", message: expect.stringContaining("autre onglet") });
    expect(await f.handle.db.select().from(jobs)).toHaveLength(0);
    const ok = await reessayerEnvoi({ status: "idle" }, form({ mediaId: ids.mediaA2, espaceClientId: f.ids.A }));
    expect(ok.status).toBe("ok");
    expect(await f.handle.db.select().from(jobs)).toMatchObject([{ type: "upload_media", payload: { mediaId: ids.mediaA2 } }]);
  });

  it("non connecté : redirigé vers /connexion", async () => {
    const { supprimerMedia, reessayerEnvoi } = await actions();
    for (const action of [supprimerMedia, reessayerEnvoi]) {
      expect(await outcome(() => action({ status: "idle" }, form({ mediaId: ids.mediaA, espaceClientId: f.ids.A })))).toBe("→ /connexion");
    }
  });
});

describe("routes de fichiers", () => {
  const get = async (id: string, kind: "fichier" | "vignette") => {
    const mod = kind === "fichier" ? await import("@/app/api/medias/[id]/fichier/route") : await import("@/app/api/medias/[id]/vignette/route");
    return mod.GET(new Request(`http://localhost/api/medias/${id}/${kind}`), { params: Promise.resolve({ id }) } as never);
  };

  it("A lit son fichier ; B reçoit 404 ; non connecté : 401", async () => {
    await as("a");
    const ok = await get(ids.mediaA, "fichier");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    await as("b");
    expect((await get(ids.mediaA, "fichier")).status).toBe(404);
    expect((await get(ids.mediaA, "vignette")).status).toBe(404);
    await as("anonyme");
    expect((await get(ids.mediaA, "fichier")).status).toBe(401);
    expect((await get(ids.mediaA, "vignette")).status).toBe(401);
  });

  it("les routes /api/medias sont hors du proxy (sinon Next recopierait le corps en mémoire et le couperait à 10 Mo)", async () => {
    const { config } = await import("@/proxy");
    expect(config.matcher.some((m) => m.startsWith("/api"))).toBe(false);
    expect(config.matcher).toContain("/mediatheque/:path*");
  });

  it("envoi (POST) non connecté : 401, rien n'est créé", async () => {
    const { POST } = await import("@/app/api/medias/route");
    await as("anonyme");
    const response = await POST(
      new Request("http://localhost/api/medias?nom=a.png", {
        method: "POST",
        headers: { origin: "http://localhost", host: "localhost", "x-espace-client": f.ids.A },
        body: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
      }),
    );
    expect(response.status).toBe(401);
    expect(await f.handle.db.select().from(media)).toHaveLength(3);
  });
});

describe("admin : « Débloquer » un média bloqué en suppression", () => {
  async function block() {
    const { eq } = await import("drizzle-orm");
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.mediaA));
    await f.handle.db.insert(jobs).values({
      type: "delete_media",
      clientId: f.ids.A,
      payload: { mediaId: ids.mediaA },
      status: "failed",
      error: "Xibo ne répond pas (délai dépassé).",
      createdByRole: "client",
    });
  }

  it("listé sur la page Clients de l'admin, avec l'avertissement de vérifier dans Xibo ; débloqué", async () => {
    await block();
    await as("admin");
    const { default: AdminPage } = await import("@/app/admin/page");
    const html = await outcome(() => AdminPage({ searchParams: Promise.resolve({}) } as never));
    expect(html).toContain("Médias bloqués en suppression");
    expect(html).toContain("Vérifiez d&#x27;abord dans Xibo");
    expect(html).toContain("Menu du midi");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Débloquer/);

    const { debloquerMedia } = await import("@/app/admin/actions");
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("→ /admin?media=debloque");
    const [row] = (await f.handle.db.select().from(media)).filter((m) => m.id === ids.mediaA);
    expect(row!.deletingAt).toBeNull();
  });

  it("client : 404 ; admin dans un espace : renvoyé vers l'espace ; rien n'est débloqué", async () => {
    await block();
    const { debloquerMedia } = await import("@/app/admin/actions");
    await as("a");
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("404");
    await asAdminIn(f.ids.A);
    expect(await outcome(() => debloquerMedia(form({ mediaId: ids.mediaA })))).toBe("→ /ecrans");
    const [row] = (await f.handle.db.select().from(media)).filter((m) => m.id === ids.mediaA);
    expect(row!.deletingAt).not.toBeNull();
  });
});

describe("mise en forme et contrôles côté navigateur", () => {
  it("taille, durée, date d'ajout en heure de Paris (y compris autour du changement d'heure)", () => {
    expect(formatSize(420_000)).toBe("410 Ko");
    expect(formatSize(500)).toBe("1 Ko");
    expect(formatSize(18_500_000)).toBe("17,6 Mo");
    expect(formatDuration(15_000)).toBe("0:15");
    expect(formatDuration(125_400)).toBe("2:05");
    expect(formatDuration(3_723_000)).toBe("1:02:03");
    // 25 octobre 2026, passage à l'heure d'hiver : 22:30 UTC la veille = 00:30 à Paris le 25.
    expect(formatAddedOn(new Date("2026-10-24T22:30:00Z"))).toBe("25 oct. 2026");
    expect(formatAddedOn(new Date("2026-10-25T22:59:00Z"))).toBe("25 oct. 2026");
    expect(formatAddedOn(new Date("2026-10-25T23:00:00Z"))).toBe("26 oct. 2026");
    // 29 mars 2026, passage à l'heure d'été : 22:30 UTC = 00:30 le 30 (UTC+2).
    expect(formatAddedOn(new Date("2026-03-28T23:30:00Z"))).toBe("29 mars 2026");
    expect(formatAddedOn(new Date("2026-03-29T22:30:00Z"))).toBe("30 mars 2026");
  });

  it("contrôle rapide avant envoi : mêmes messages que le serveur", () => {
    expect(precheck({ name: "a.png", type: "image/png", size: 0 })).toBe("Le fichier est vide\u00a0: choisissez un autre fichier.");
    expect(precheck({ name: "a.pdf", type: "application/pdf", size: 10 })).toMatch(/^Format non pris en charge/);
    expect(precheck({ name: "a.gif", type: "image/gif", size: 10 })).toMatch(/^Format non pris en charge/);
    expect(precheck({ name: "a.jpg", type: "image/jpeg", size: 21 * 1024 * 1024 })).toBe("Image trop lourde\u00a0: 20 Mo au maximum.");
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 301 * 1024 * 1024 })).toBe("Vidéo trop lourde\u00a0: 300 Mo au maximum.");
    expect(precheck({ name: "IMG_0001.MOV", type: "video/quicktime", size: 50 * 1024 * 1024 })).toBeNull();
    expect(precheck({ name: "photo.jpeg", type: "", size: 1000 })).toBeNull();
  });
});
