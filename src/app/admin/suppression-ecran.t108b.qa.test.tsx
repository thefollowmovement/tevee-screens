// T108b (QA) : action « Supprimer l'écran » et fiche de l'écran, cas limites
// côté page : admin anglophone (refus et états en anglais), entrées vides ou
// invalides, double envoi, admin dans l'espace d'un client, compte gérant
// limité. Page / action → garde → session better-auth → base PGlite ; seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés. Aucun appel à
// Xibo (la tâche n'est pas lancée). Aucune date fixe (règle T38).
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

describe("T108b QA : action et fiche, cas limites", () => {
  it("admin anglophone : refus, « suppression en cours » et échec en anglais, sans texte français", async () => {
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    expect(await deleteAction(owned)).toEqual({
      status: "error",
      message: "This screen is assigned to a client: first remove it from the client.",
    });
    expect(await deleteAction(free)).toBe(`→ /admin/ecrans/${free}?demande=suppression`);
    const during = await screenPage(free, { demande: "suppression" });
    expect(during).toContain("Deleting the screen: it will disappear from the app once this is done.");
    expect(during).not.toContain("Suppression de l'écran en cours");
    await db().update(jobs).set({ status: "failed", error: null }).where(eq(jobs.type, "delete_screen"));
    const failed = await screenPage(free);
    expect(failed).toContain("Retry the deletion");
    expect(failed).toContain("The screen couldn't be fully deleted");
    expect(failed).not.toContain("Relancer la suppression");
  });

  it("identifiant vide, inconnu ou piégé : message d'erreur lisible, aucune tâche", async () => {
    await as("admin");
    for (const id of ["", "inconnu", "../../etc", "x".repeat(400)]) {
      const result = await deleteAction(id);
      expect(typeof result === "object" && result !== null && (result as { status: string }).status).toBe("error");
      const message = (result as { message: string }).message;
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toMatch(/Error|undefined|null|stack|SQL/i);
    }
    expect(await deletionJobs()).toEqual([]);
  });

  it("double envoi du formulaire : une seule tâche, la page suit la même", async () => {
    await as("admin");
    const [x, y] = await Promise.all([deleteAction(free), deleteAction(free)]);
    expect(x).toBe(`→ /admin/ecrans/${free}?demande=suppression`);
    expect(y).toBe(`→ /admin/ecrans/${free}?demande=suppression`);
    expect(await deletionJobs()).toHaveLength(1);
  });

  it("écran en cours de suppression : la fiche ne propose plus ni « Attribuer » ni un second bouton de suppression", async () => {
    await as("admin");
    await deleteAction(free);
    const html = await screenPage(free);
    expect(html).not.toContain("Attribuer à un client");
    expect(html).not.toContain("Oui, supprimer l'écran");
    expect(html).toContain("Suppression de l'écran en cours");
  });

  it("admin dans l'espace du client, client propriétaire de l'ancien écran : action refusée même sur un écran déjà marqué", async () => {
    await as("admin");
    await deleteAction(free);
    await db().delete(sessions);
    await asAdminIn(f.ids.A);
    expect(await deleteAction(free)).toBe("404");
    await db().delete(sessions);
    await as("a");
    expect(await deleteAction(free)).toBe("404");
    expect(await deleteAction(owned)).toBe("404");
    expect(await deletionJobs()).toHaveLength(1);
    expect((await db().select().from(screens).where(eq(screens.id, owned)))[0]!.deletingAt).toBeNull();
  });
});
