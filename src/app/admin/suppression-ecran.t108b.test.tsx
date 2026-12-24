// T108b : bouton « Supprimer l'écran » de la fiche admin d'un écran et action
// `supprimerEcran`. De bout en bout : page / action → garde → session
// better-auth → base PGlite. Seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés. Aucun appel à Xibo ici (la tâche n'est pas lancée).
// Aucune date fixe (règle T38).
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, screens, sessions, users } from "@/server/db/schema";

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
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
const db = () => f.handle.db;

let free: string;
let owned: string;
beforeEach(async () => {
  state.headers = new Headers();
  await db().delete(sessions);
  await db().delete(auditLog);
  await db().delete(jobs);
  await db().delete(screens);
  await db().update(users).set({ locale: "fr", limitedToRestaurants: false, active: true });
  const rows = await db()
    .insert(screens)
    .values([
      { clientId: null, name: "Ancienne TV", xiboDisplayId: 11 },
      { clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 12 },
    ])
    .returning();
  free = rows[0]!.id;
  owned = rows[1]!.id;
});

async function as(who: "admin" | "a" | "b") {
  state.headers = await f.login(who);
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

async function screenPage(id: string, query: Record<string, string> = {}): Promise<string> {
  const Page = (await import("@/app/admin/ecrans/[id]/page")).default;
  const result = await attempt(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) } as never));
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};
async function deleteAction(id: string) {
  const { supprimerEcran } = await import("./gestion-actions");
  return attempt(() => supprimerEcran({ status: "idle" }, form({ screenId: id })));
}
const deletionJobs = async () => db().select().from(jobs).where(eq(jobs.type, "delete_screen"));

describe("T108b : bouton « Supprimer l'écran »", () => {
  it("admin global, écran sans client encore connu de Xibo : bouton et confirmation qui prévient du retour à la synchro", async () => {
    await as("admin");
    const html = await screenPage(free);
    expect(html).toContain("Supprimer l'écran");
    expect(html).toContain("Supprimer « Ancienne TV »\u00a0?");
    expect(html).toContain("Oui, supprimer l'écran");
    expect(html).toContain("réapparaîtra dans « Nouveaux écrans détectés »");
    expect(html).toMatch(/<button type="button"[^>]*>Supprimer l'écran/);
  });

  it("écran introuvable dans Xibo : pas d'avertissement de retour ; en anglais pour un admin anglophone", async () => {
    await db().update(screens).set({ xiboMissingAt: new Date() }).where(eq(screens.id, free));
    await as("admin");
    expect(await screenPage(free)).not.toContain("réapparaîtra");
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const en = await screenPage(free);
    expect(en).toContain("Delete the screen");
    expect(en).toContain("Yes, delete the screen");
  });

  it("écran avec un client : pas de bouton", async () => {
    await as("admin");
    const html = await screenPage(owned);
    expect(html).toContain("Retirer du client");
    expect(html).not.toContain("Supprimer l'écran");
  });

  it("client, autre client et admin dans l'espace d'un client : ni page, ni action", async () => {
    for (const who of ["a", "b"] as const) {
      await as(who);
      expect(await screenPage(free)).toBe("404");
      expect(await deleteAction(free)).toBe("404");
    }
    await asAdminIn(f.ids.A);
    expect(await screenPage(free)).toMatch(/^→ /);
    expect(await deleteAction(free)).toBe("404");
    expect(await deletionJobs()).toEqual([]);
    expect((await db().select().from(screens).where(eq(screens.id, free)))[0]!.deletingAt).toBeNull();
  });

  it("action de l'admin global : tâche créée, page en « suppression en cours » ; écran avec client : refus lisible", async () => {
    await as("admin");
    expect(await deleteAction(free)).toBe(`→ /admin/ecrans/${free}?demande=suppression`);
    expect(await deletionJobs()).toHaveLength(1);
    const html = await screenPage(free, { demande: "suppression" });
    expect(html).toContain("Suppression de l'écran en cours");
    expect(html).not.toContain("Attribuer à un client");

    const refused = await deleteAction(owned);
    expect(refused).toEqual({ status: "error", message: "Cet écran est attribué à un client\u00a0: retirez-le d'abord du client." });

    // Écran supprimé pendant le suivi : retour à la vue d'ensemble.
    await db().delete(screens).where(eq(screens.id, free));
    expect(await screenPage(free, { demande: "suppression" })).toBe("→ /admin");
    expect(await screenPage(free)).toBe("404");
  });

  it("suppression en échec : message et « Relancer la suppression »", async () => {
    await as("admin");
    await deleteAction(free);
    await db().update(jobs).set({ status: "failed", error: "Xibo est injoignable." }).where(eq(jobs.type, "delete_screen"));
    const html = await screenPage(free);
    expect(html).toContain("La suppression de l'écran n'a pas pu se terminer");
    expect(html).toContain("Détail\u00a0: Xibo est injoignable.");
    expect(html).toContain("Relancer la suppression");
  });
});

async function overviewPage(): Promise<string> {
  const Page = (await import("@/app/admin/page")).default;
  const result = await attempt(() => Page({ searchParams: Promise.resolve({}) } as never));
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
/** Bloc « Nouveaux écrans détectés » de l'écran `name`. */
const detectedItem = (html: string, name: string) =>
  html.split('data-testid="ecran-detecte"').find((part) => part.includes(name)) ?? "";

describe("T108b : vue d'ensemble, écran en cours de suppression", () => {
  it("plus de formulaire d'attribution : « suppression en cours » puis échec, avec un lien vers sa page ; les autres écrans gardent le formulaire", async () => {
    const other = (await db().insert(screens).values({ clientId: null, name: "Nouvelle TV", xiboDisplayId: 13 }).returning())[0]!.id;
    await as("admin");
    let html = await overviewPage();
    expect(detectedItem(html, "Ancienne TV")).toContain("Attribuer");
    expect(detectedItem(html, "Ancienne TV")).not.toContain('data-testid="suppression-ecran"');

    await deleteAction(free);
    html = await overviewPage();
    let item = detectedItem(html, "Ancienne TV");
    expect(item).toContain('data-etat="active"');
    expect(item).toContain("Suppression de l'écran en cours");
    expect(item).toContain(`href="/admin/ecrans/${free}"`);
    expect(item).not.toContain("<form");
    expect(item).not.toContain('name="clientId"');
    expect(detectedItem(html, "Nouvelle TV")).toContain("<form");
    expect(detectedItem(html, "Nouvelle TV")).not.toContain("Suppression de l'écran");

    await db().update(jobs).set({ status: "failed", error: "Xibo est injoignable." }).where(eq(jobs.type, "delete_screen"));
    html = await overviewPage();
    item = detectedItem(html, "Ancienne TV");
    expect(item).toContain('data-etat="failed"');
    expect(item).toContain("La suppression de l'écran n'a pas pu se terminer");
    expect(item).toContain(`href="/admin/ecrans/${free}"`);
    expect(item).not.toContain("<form");

    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    item = detectedItem(await overviewPage(), "Ancienne TV");
    expect(item).toContain("The screen couldn't be fully deleted");
    expect(item).toContain("View progress");
    expect(item).not.toContain("La suppression");
    await db().delete(screens).where(eq(screens.id, other));
  });
});
