// T14h — tests QA (pages) : page /admin avec des médias bloqués de plusieurs
// clients (seulement les bloqués, dernière erreur de SUPPRESSION, nom du
// client), « Débloquer » par l'action serveur (refusé à un client, à l'admin
// dans un espace), puis la carte du commerçant repasse à « Prêt » dans la
// médiathèque et le dépôt de fichier l'ajoute à l'écran. Aucun appel au
// serveur des écrans : tout se passe en base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, media, restaurants, screenItems, screens, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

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
let storageDir: string;
let ip = 0;
const ids = { vitrine: "", blockedA: "", blockedB: "", activeA: "", normalB: "", failedA: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14h-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

/** 25 octobre 2026 : 01:30 UTC = 02:30 heure d'hiver (heure répétée à Paris). */
const T0 = new Date("2026-10-25T01:30:00Z").getTime();
const MIN = 60_000;

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const [resto] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Bastille" }).returning();
  ids.vitrine = (
    await db.insert(screens).values({ clientId: f.ids.A, restaurantId: resto!.id, name: "Vitrine", xiboDisplayId: 1 }).returning()
  )[0]!.id;
  const add = async (clientId: string, name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", createdAt: new Date(T0 - 100 * MIN), ...extra })
        .returning()
    )[0]!.id;
  ids.blockedA = await add(f.ids.A, "Carte bloquée A", { xiboMediaId: 71, deletingAt: new Date(T0) });
  ids.blockedB = await add(f.ids.B, "Pain bloqué B", { xiboMediaId: 72, deletingAt: new Date(T0 + MIN) });
  ids.activeA = await add(f.ids.A, "Suppression active A", { xiboMediaId: 73, deletingAt: new Date(T0) });
  ids.normalB = await add(f.ids.B, "Normal B", { xiboMediaId: 74 });
  ids.failedA = await add(f.ids.A, "Échec non bloqué A", { xiboMediaId: 75 });
  const job = (clientId: string, mediaId: string, type: "delete_media" | "upload_media", status: "failed" | "pending" | "succeeded", at: number, error: string | null) =>
    db.insert(jobs).values({ clientId, type, status, payload: { mediaId }, error, createdAt: new Date(at), createdByRole: "client" });
  // Plusieurs anciennes suppressions en échec : seule la dernière s'affiche.
  for (let i = 0; i < 30; i++) await job(f.ids.A, ids.blockedA, "delete_media", "failed", T0 - (40 - i) * MIN, `Ancienne erreur A ${i}`);
  await job(f.ids.A, ids.blockedA, "delete_media", "failed", T0 - 5 * MIN, "Dernière erreur de suppression A");
  // Envoi en échec plus récent : jamais affiché comme erreur de suppression.
  await job(f.ids.A, ids.blockedA, "upload_media", "failed", T0 - MIN, "Erreur d'envoi A");
  await job(f.ids.B, ids.blockedB, "delete_media", "failed", T0, "Dernière erreur de suppression B");
  await job(f.ids.A, ids.activeA, "delete_media", "pending", T0, null);
  await job(f.ids.B, ids.normalB, "delete_media", "failed", T0, "Erreur B non bloquée");
  await job(f.ids.A, ids.failedA, "delete_media", "failed", T0, "Erreur A non bloquée");
});

async function as(who: "admin" | "a" | "b") {
  ip += 1;
  state.headers = await f.login(who, `203.0.113.${(ip % 250) + 1}`);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const props = (searchParams: Record<string, string> = {}) =>
  ({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }) as never;
const adminPage = (sp: Record<string, string> = {}) => render(async () => (await import("@/app/admin/page")).default(props(sp)));
const mediatheque = () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props()));
async function call(action: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await action());
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
};
/** Fragment du HTML de la carte d'un média dans la médiathèque (du nom jusqu'à la carte suivante). */
function card(html: string, name: string): string {
  const start = html.indexOf(name);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf("</li>", start);
  return html.slice(start, end === -1 ? undefined : end);
}

describe("QA T14h — page /admin : médias bloqués de plusieurs clients", () => {
  it("liste seulement les bloqués sans tâche active, avec le nom du client et la dernière erreur de suppression", async () => {
    await as("admin");
    const html = await adminPage();
    expect(html).toContain("Médias bloqués en suppression");
    expect(html).toContain("Carte bloquée A");
    expect(html).toContain("Pain bloqué B");
    expect(html).toContain("Dernière erreur de suppression A");
    expect(html).toContain("Dernière erreur de suppression B");
    for (const absent of ["Suppression active A", "Normal B", "Échec non bloqué A", "Erreur d'envoi A", "Ancienne erreur A", "Erreur B non bloquée"]) {
      expect(html).not.toContain(absent);
    }
    // Un bouton « Débloquer » par média bloqué, chacun avec son identifiant.
    expect(html.match(/name="mediaId"/g)).toHaveLength(2);
    expect(html).toContain(`value="${ids.blockedA}"`);
    expect(html).toContain(`value="${ids.blockedB}"`);
  });

  it("aucun média bloqué : pas de section", async () => {
    await f.handle.db.update(media).set({ deletingAt: null });
    await as("admin");
    const html = await adminPage();
    expect(html).not.toContain("Médias bloqués en suppression");
    expect(html).not.toContain('name="mediaId"');
  });

  it("client A, client B : la page /admin et l'action « Débloquer » leur sont refusées ; rien n'est débloqué", async () => {
    const actions = await import("./actions");
    for (const who of ["a", "b"] as const) {
      await as(who);
      expect(await adminPage()).not.toContain("Carte bloquée A");
      expect(await call(() => actions.debloquerMedia(form({ mediaId: ids.blockedA })))).toBe("404");
    }
    const rows = await f.handle.db.select().from(media).where(eq(media.id, ids.blockedA));
    expect(rows[0]!.deletingAt).not.toBeNull();
    const marked = (await f.handle.db.select().from(jobs)).filter((j) => (j.payload as Record<string, unknown>).unblockedAt);
    expect(marked).toEqual([]);
  });

  it("parcours : Débloquer (admin) → disparaît de /admin, l'autre client reste ; « Prêt » dans la médiathèque de A ; le dépôt de fichier l'ajoute à l'écran", async () => {
    const actions = await import("./actions");
    // Avant : la carte de A est « Échec de la suppression ».
    await as("a");
    expect(card(await mediatheque(), "Carte bloquée A")).toContain("Échec de la suppression");

    await as("admin");
    // Média avec une tâche active : refus explicite, rien ne change.
    expect(await call(() => actions.debloquerMedia(form({ mediaId: ids.activeA })))).toBe("→ /admin?erreur=suppression-active");
    expect(await call(() => actions.debloquerMedia(form({ mediaId: "inconnu" })))).toBe("→ /admin?erreur=media-introuvable");
    expect(await call(() => actions.debloquerMedia(form({ mediaId: ids.blockedA })))).toBe("→ /admin?media=debloque");
    const html = await adminPage({ media: "debloque" });
    expect(html).not.toContain("Carte bloquée A");
    expect(html).toContain("Pain bloqué B");

    await as("a");
    const lib = await mediatheque();
    const blockedCard = card(lib, "Carte bloquée A");
    expect(blockedCard).toContain("Prêt");
    expect(blockedCard).not.toContain("Échec de la suppression");
    expect(blockedCard).not.toContain("Réessayer la suppression");
    // L'échec non débloqué d'un autre média reste affiché.
    expect(card(lib, "Échec non bloqué A")).toContain("Échec de la suppression");

    const editor = await import("@/app/(client)/ecrans/[id]/actions");
    const idle = { status: "idle" as const, message: "" } as never;
    const result = await editor.ajouterMediaDepose(idle, form({ screenId: ids.vitrine, mediaId: ids.blockedA, espaceClientId: f.ids.A }));
    expect(result).toMatchObject({ status: "ok" });
    const items = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.vitrine));
    expect(items.map((i) => i.mediaId)).toEqual([ids.blockedA]);
    // Le média non débloqué reste refusé par le dépôt.
    const refused = await editor.ajouterMediaDepose(idle, form({ screenId: ids.vitrine, mediaId: ids.failedA, espaceClientId: f.ids.A }));
    expect(refused).toMatchObject({ status: "error" });

    // Client B : le média de A reste introuvable pour lui (dépôt et médiathèque).
    await as("b");
    expect(await mediatheque()).not.toContain("Carte bloquée A");
  });

  it("admin dans l'espace de A : renvoyé vers /ecrans, rien n'est débloqué", async () => {
    const actions = await import("./actions");
    await as("admin");
    const { getAuthService, getCurrentSession } = await import("@/server/auth/next");
    const session = await getCurrentSession();
    await getAuthService().openClientSpace(session!, f.ids.A);
    expect(await call(() => actions.debloquerMedia(form({ mediaId: ids.blockedA })))).toBe("→ /ecrans");
    const rows = await f.handle.db.select().from(media).where(eq(media.id, ids.blockedA));
    expect(rows[0]!.deletingAt).not.toBeNull();
  });
});
