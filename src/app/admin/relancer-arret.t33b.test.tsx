// T33b : fiche d'un client (équipe Tevee) quand un écran qui n'est plus à lui
// n'a pas été nettoyé dans Xibo : texte qui nomme « Réessayer » de la page de
// l'écran, lien vers cette page (admin global seulement, jamais sur la fiche
// d'un autre client), et texte correct pour un client ACTIF (remise en route
// ratée : pas de « Relancer l'arrêt »). De bout en bout : page → garde →
// session better-auth → base PGlite. Seuls `next/headers`, `next/navigation`
// et `next/cache` sont simulés. Aucun appel à Xibo ici.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, jobs, screens, sessions, users } from "@/server/db/schema";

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
  usePathname: () => "/admin/clients",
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

const adminCtx = (): AccessContext => ({ userId: f.ids.admin, role: "admin", clientId: null });
const db = () => f.handle.db;

beforeEach(async () => {
  state.headers = new Headers();
  await db().delete(sessions);
  await db().delete(auditLog);
  await db().delete(jobs);
  await db().delete(screens);
  await db().update(clients).set({ active: true });
  await db().update(users).set({ locale: "fr", limitedToRestaurants: false, active: true });
  await db().insert(screens).values([
    { clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 },
    { clientId: f.ids.A, name: "Caisse", xiboDisplayId: 2 },
    { clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3 },
  ]);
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

async function page(id: string, query: Record<string, string> = {}): Promise<string> {
  const Page = (await import("@/app/admin/clients/[id]/page")).default;
  const result = await attempt(() =>
    Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) } as never),
  );
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
async function screenPage(id: string): Promise<string> {
  const Page = (await import("@/app/admin/ecrans/[id]/page")).default;
  const result = await attempt(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never));
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ");
const linksBlock = (html: string) => html.split('data-testid="ecrans-a-nettoyer"')[1]?.split("</ul>")[0];

/** Suivi de A (désactivation, ou réactivation après désactivation) : toutes ses tâches en échec. */
async function followUpFailed(clientId: string, kind: "stop" | "resume") {
  const data = createDataAccess(db());
  await data.clients.setActive(adminCtx(), clientId, false, new Date(Date.now() - 120_000));
  if (kind === "resume") {
    await db().update(jobs).set({ status: "succeeded" }).where(eq(jobs.clientId, clientId));
    await data.clients.setActive(adminCtx(), clientId, true, new Date(Date.now() - 60_000));
  }
  await db()
    .update(jobs)
    .set({ status: "failed", error: "Service indisponible." })
    .where(eq(jobs.status, "pending"));
}

/** « Caisse » quitte A : libérée (ou attribuée à B), et la tâche qui devait la nettoyer est en échec. */
async function caisseLeftUncleaned(to: "libre" | "B") {
  const [caisse] = await db().select().from(screens).where(eq(screens.name, "Caisse"));
  const clientId = to === "B" ? f.ids.B : null;
  await db()
    .update(screens)
    .set({ clientId, name: to === "B" ? "Caisse secrète B" : "Caisse" })
    .where(eq(screens.id, caisse!.id));
  await db().insert(jobs).values({
    clientId,
    type: "prepare_screen",
    status: "failed",
    error: "Détail secret de B.",
    payload: { screenId: caisse!.id },
    // T83a : toujours après les tâches de `followUpFailed`, même créée dans la même milliseconde
    // (la base de test ne date pas plus finement ; à égalité, l'ordre serait tiré au sort).
    createdAt: new Date(Date.now() + 1),
  });
  return caisse!.id;
}

describe("T33b — lien vers la page de l'écran parti, non nettoyé", () => {
  it("client désactivé : texte avec « Réessayer », lien vers la page de l'écran (vrai lien ≥ 44 px), pas de bouton « Relancer l'arrêt » ; la page de l'écran propose bien « Réessayer »", async () => {
    await followUpFailed(f.ids.A, "stop");
    const caisseId = await caisseLeftUncleaned("libre");
    await as("admin");
    const html = await page(f.ids.A);
    expect(visible(html)).toContain(
      "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».",
    );
    expect(html).not.toContain('data-testid="relancer-arret"');
    const block = linksBlock(html)!;
    expect(block).toBeDefined();
    expect(block).toMatch(
      new RegExp(`<a class="[^"]*min-h-11[^"]*" href="/admin/ecrans/${caisseId}">Ouvrir la page de l'écran à nettoyer</a>`),
    );

    // La page visée propose bien « Réessayer » (relancer la libération).
    const screen = visible(await screenPage(caisseId));
    expect(screen).toContain("Réessayer");

    // Message d'erreur de la relance : renvoie vers le même bouton.
    expect(visible(await page(f.ids.A, { erreur: "arret-ecran-ailleurs" }))).toContain(
      "Un écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: utilisez d'abord « Réessayer » sur sa page (lien ci-dessous, dans « Sur les écrans du client »). Rien n'a été relancé.",
    );

    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const en = await page(f.ids.A);
    expect(visible(en)).toContain(
      "1 screen that no longer belongs to this client wasn't cleaned up in Xibo: open its page (link below) and use “Try again”.",
    );
    expect(visible(linksBlock(en)!)).toContain("Open the page of the screen to clean up");
    expect(en).toMatch(/<ul [^>]*aria-label="Screens to clean up"[^>]*data-testid="ecrans-a-nettoyer"/);
  });

  it("client ACTIF, remise en route ratée, écran ensuite libéré non nettoyé : pas de « Relancer l'arrêt » dans le texte (fr et en), lien vers l'écran", async () => {
    await followUpFailed(f.ids.A, "resume");
    const caisseId = await caisseLeftUncleaned("libre");
    await as("admin");
    const html = await page(f.ids.A);
    const section = visible(html.split('data-testid="etat-ecrans-client"')[1]!);
    expect(section).toContain(
      "Remise en route incomplète (en échec\u00a0: 2/2). Une alerte a été ouverte. 1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».",
    );
    expect(section).not.toContain("Relancer l'arrêt");
    expect(html).not.toContain('data-testid="relancer-arret"');
    expect(linksBlock(html)).toContain(`href="/admin/ecrans/${caisseId}"`);

    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const en = visible((await page(f.ids.A)).split('data-testid="etat-ecrans-client"')[1]!);
    expect(en).toContain(
      "Restart incomplete (failed: 2/2). An alert was opened. 1 screen that no longer belongs to this client wasn't cleaned up in Xibo: open its page (link below) and use “Try again”.",
    );
    expect(en).not.toContain("Retry the stop");
  });

  it("écran passé chez B : le lien est sur la fiche de A seulement, sans rien de B ; la fiche de B n'en a pas", async () => {
    await followUpFailed(f.ids.A, "stop");
    const caisseId = await caisseLeftUncleaned("B");
    await as("admin");
    const htmlA = await page(f.ids.A);
    expect(linksBlock(htmlA)).toContain(`href="/admin/ecrans/${caisseId}"`);
    const sectionA = htmlA.split('data-testid="etat-ecrans-client"')[1]!.split("</section>")[0]!;
    expect(sectionA).not.toContain("Caisse secrète B");
    expect(sectionA).not.toContain("Détail secret de B.");
    expect(sectionA).not.toContain(f.ids.B);

    const htmlB = await page(f.ids.B);
    expect(htmlB).not.toContain('data-testid="ecrans-a-nettoyer"');
    expect(visible(htmlB)).not.toContain("n'a pas été nettoyé dans Xibo");
  });

  it("rôles : la fiche (et donc le lien) et la page de l'écran sont refusées au commerçant, au gérant de B et à l'admin dans l'espace d'un client", async () => {
    // Client A actif (remise en route ratée) : ses utilisateurs peuvent se connecter.
    await followUpFailed(f.ids.A, "resume");
    const caisseId = await caisseLeftUncleaned("libre");
    await as("admin");
    expect(linksBlock(await page(f.ids.A))).toContain(`href="/admin/ecrans/${caisseId}"`);

    await as("anonyme");
    expect(await page(f.ids.A)).toBe("→ /connexion");
    for (const who of ["a", "b"] as const) {
      await as(who);
      expect(await page(f.ids.A)).toBe("404");
      expect(await screenPage(caisseId)).toBe("404");
    }
    await asAdminIn(f.ids.A);
    expect(await page(f.ids.A)).toBe("→ /ecrans");
    expect(await screenPage(caisseId)).toBe("→ /ecrans");
  });
});
