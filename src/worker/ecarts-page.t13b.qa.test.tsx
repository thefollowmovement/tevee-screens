// T13b — QA : rendu de la page « Écarts avec Xibo » (/admin/ecarts) avec des
// données piégées (HTML dans les noms et messages), beaucoup d'écarts
// ouverts, et une revérification en échec. Même banc que
// ecarts-page.t13b.test.tsx : page → garde → session better-auth → PGlite.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, clients, jobs, restaurants, screens, sessions, users } from "@/server/db/schema";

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
let screenIds: string[] = [];

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f?.close();
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ active: true });
  screenIds = (await db.select({ id: screens.id }).from(screens).orderBy(screens.xiboDisplayId)).map((s) => s.id);
  if (screenIds.length < 2) {
    const rows = await db
      .insert(screens)
      .values([
        { xiboDisplayId: 9101, name: "QA 1" },
        { xiboDisplayId: 9102, name: "QA 2" },
      ])
      .returning({ id: screens.id });
    screenIds = rows.map((r) => r.id);
  }
});

const db = () => f.handle.db;

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

/** Rendu brut (non décodé) : sert à vérifier l'échappement. */
async function renderRaw(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  const result = await attempt(async () => page());
  if (typeof result === "string") return result;
  return renderToStaticMarkup(result as ReactElement);
}

async function attach(screenId: string, clientId: string, name: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, clientId)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId, restaurantId: r!.id, name }).where(eq(screens.id, screenId));
}

function driftRow(screenId: string, clientId: string, i: number, createdAt: Date, over: Partial<typeof alerts.$inferInsert> = {}) {
  return {
    clientId,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qa-${i}`,
    details: { screenId, kind: "orphan_event", key: `qa-${i}`, scope: "events" },
    message: `Écran : événement inconnu n° ${i}`,
    createdAt,
    ...over,
  };
}

describe("QA T13b — échappement HTML sur la page", () => {
  it("noms d'écran, de client, de média et message technique piégés : rendus en texte, jamais en balises", async () => {
    const [s1] = screenIds;
    const [clientA] = await db().select().from(clients).where(eq(clients.id, f.ids.A));
    const xss = `<img src=x onerror="alert(1)">`;
    await db().update(clients).set({ name: `Client ${xss}` }).where(eq(clients.id, f.ids.A));
    try {
      await attach(s1!, f.ids.A, `Écran ${xss}`);
      await db().insert(alerts).values(
        driftRow(s1!, f.ids.A, 1, new Date(Date.now() - 60_000), {
          details: { screenId: s1, kind: "widget_missing", mediaName: "<script>alert(2)</script>.jpg", key: "k", scope: "widgets" },
          message: `<b>gras</b> & <a href="javascript:alert(3)">lien</a>`,
        }),
      );
      state.headers = await f.login("admin");
      const html = await renderRaw();
      expect(html).toContain('data-testid="ecart-ecran"');
      // (Le seul <script> attendu est celui que React ajoute pour les formulaires.)
      expect(html).not.toMatch(/<img|<script>alert|<b>|<a href="javascript/);
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
      expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;.jpg");
      expect(html).toContain("&lt;b&gt;gras&lt;/b&gt; &amp; &lt;a href=");
      // Le nom piégé apparaît aussi dans le libellé accessible du bouton, échappé.
      // (Espace insécable avant « : », rendue par React comme le caractère U+00A0 brut.)
      expect(html).toContain('<span class="sr-only">\u00a0: Écran &lt;img src=x onerror=&quot;alert(1)&quot;&gt;</span>');
    } finally {
      await db().update(clients).set({ name: clientA!.name }).where(eq(clients.id, f.ids.A));
    }
  });
});

describe("QA T13b — beaucoup d'écarts ouverts", () => {
  // Plus de 500 écarts ouverts (panne massive côté Xibo) : la page lit les
  // écarts les plus ANCIENS d'abord (500 affichés + 1 ligne témoin pour la
  // mention « Trop d'écarts ») ; l'écart le plus ancien reste donc affiché et
  // ce sont les plus récents qui ne sont pas montrés.
  it("au-delà de 500 écarts ouverts, l'écart le plus ancien reste affiché", async () => {
    const [s1, s2] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await attach(s2!, f.ids.B, "Caisse");
    const now = Date.now();
    await db()
      .insert(alerts)
      .values(driftRow(s2!, f.ids.B, 0, new Date(now - 72 * 3_600_000), { message: "QA le plus ancien" }));
    const rows = Array.from({ length: 510 }, (_, i) => driftRow(s1!, f.ids.A, i + 1, new Date(now - (i + 1) * 60_000)));
    await db().insert(alerts).values(rows);
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(html).toContain("QA le plus ancien");
  });

  it("une revérification en échec avec un message piégé reste du texte", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await db().insert(alerts).values(driftRow(s1!, f.ids.A, 1, new Date(Date.now() - 60_000)));
    await db().insert(jobs).values({
      type: "reconcile",
      clientId: f.ids.A,
      createdByRole: "admin",
      payload: { screenId: s1 },
      status: "failed",
      error: "<script>alert(4)</script>",
      finishedAt: new Date(),
    });
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(html).toContain('data-etat="failed"');
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("Vérification impossible\u00a0: &lt;script&gt;");
  });
});

describe("QA T13b — mobile (375 px) : contrôle statique du rendu", () => {
  // Playwright n'a pas été lancé (pas de build ni de données d'écart dans le
  // jeu e2e) : on vérifie au moins que chaque zone cliquable a une hauteur
  // minimale de 44 px (min-h-11) et que les textes longs peuvent se couper.
  it("liens, boutons et « Détail technique » : min-h-11 ; noms longs : break-words, titre en wrap-anywhere (T14r)", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "É".repeat(120));
    await db()
      .insert(alerts)
      .values(driftRow(s1!, f.ids.A, 1, new Date(Date.now() - 60_000), { message: "x".repeat(2_000) }));
    state.headers = await f.login("admin");
    const html = await renderRaw();
    const main = html.slice(html.indexOf('aria-label="Écarts par écran"'));
    const interactive = main.match(/<(a|button|summary)\b[^>]*>/g) ?? [];
    expect(interactive.length).toBeGreaterThanOrEqual(3);
    for (const tag of interactive) expect(tag).toMatch(/min-h-11/);
    // T14r : le nom de l'écran (lien inline-flex) va à la ligne n'importe où (wrap-anywhere, plus fort que break-words).
    expect(main).toMatch(/<h2[^>]*wrap-anywhere/);
    expect(main).toMatch(/<p class="whitespace-pre-wrap break-words">x{2000}<\/p>/);
  });
});
