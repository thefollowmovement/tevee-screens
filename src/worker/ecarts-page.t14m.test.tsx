// T14m : page « Écarts avec Xibo » (/admin/ecarts) — pas de bandeau « Aucun
// écart : Xibo correspond… » au-dessus d'une carte « vérification partielle »
// ou « vérification impossible » ; mention « Trop d'écarts » seulement au-delà
// de 500 écarts ouverts (une 501e ligne est lue pour le savoir).
// Même banc que ecarts-page.t13b.qa2.test.tsx : page → garde → session
// better-auth → PGlite. Seuls `next/headers`, `next/navigation` et `next/cache`
// sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, restaurants, screens, sessions, users } from "@/server/db/schema";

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
        { xiboDisplayId: 9301, name: "T14m 1" },
        { xiboDisplayId: 9302, name: "T14m 2" },
      ])
      .returning({ id: screens.id });
    screenIds = rows.map((r) => r.id);
  }
});

const db = () => f.handle.db;

async function render(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  let result: unknown;
  try {
    result = await page();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
  // Texte décodé (apostrophes, guillemets, esperluettes) pour comparer aux phrases.
  return renderToStaticMarkup(result as ReactElement)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

const cards = (html: string) => html.split('data-testid="ecart-ecran"').slice(1);

async function attach(screenId: string, clientId: string, name: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, clientId)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId, restaurantId: r!.id, name }).where(eq(screens.id, screenId));
}

function driftRow(screenId: string, clientId: string, i: number, createdAt: Date, message = `QA2 écart ${i}`) {
  return {
    clientId,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qa2-${i}`,
    details: { screenId, kind: "orphan_event", key: `qa2-${i}`, scope: "events:orphans" },
    message,
    createdAt,
  };
}

const BANNER = "Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.";
const MENTION = "Trop d'écarts ouverts\u00a0: seuls les 500 plus anciens sont affichés.";

/** Dernière revérification de l'écran : tâche `reconcile` terminée il y a une minute. */
async function check(screenId: string, values: { status: "succeeded" | "failed"; result?: unknown; error?: string }) {
  const finishedAt = new Date(Date.now() - 60_000);
  await db()
    .insert(jobs)
    .values({
      type: "reconcile",
      clientId: f.ids.A,
      createdByRole: "admin",
      payload: values.result === undefined ? { screenId } : { screenId, result: values.result },
      status: values.status,
      error: values.error ?? null,
      createdAt: new Date(finishedAt.getTime() - 5_000),
      finishedAt,
    });
}

describe("T14m — bandeau « Aucun écart » et cartes de revérification", () => {
  it("vérification impossible (Xibo n'a pas répondu), aucun écart ouvert : pas de bandeau", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await check(s1!, { status: "failed", error: "Vérification impossible : Xibo n'a pas répondu, réessayez dans quelques minutes." });
    state.headers = await f.login("admin");
    const html = await render();
    const [card] = cards(html);
    expect(card).toContain('data-etat="failed"');
    expect(card).toContain("Vérification impossible");
    expect(html).not.toContain(BANNER);
    expect(html).not.toContain('data-testid="aucun-ecart"');
  });

  it("vérification impossible pour une autre raison : pas de bandeau non plus", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await check(s1!, { status: "failed", error: "Vérification impossible : erreur interne du worker" });
    state.headers = await f.login("admin");
    const html = await render();
    expect(cards(html)[0]).toContain('data-etat="failed"');
    expect(html).not.toContain(BANNER);
  });

  it("une carte partielle parmi d'autres sans écart : pas de bandeau", async () => {
    const [s1, s2] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await attach(s2!, f.ids.A, "Caisse");
    await check(s1!, { status: "succeeded", result: { outcome: "checked", drifts: 0 } });
    await check(s2!, { status: "succeeded", result: { outcome: "checked", drifts: 0, partial: true } });
    state.headers = await f.login("admin");
    const html = await render();
    expect(cards(html)).toHaveLength(2);
    expect(html).toContain('data-etat="partial"');
    expect(html).not.toContain(BANNER);
  });

  it("revérification complète sans écart : le bandeau reste affiché (pas de régression)", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await check(s1!, { status: "succeeded", result: { outcome: "checked", drifts: 0 } });
    state.headers = await f.login("admin");
    const html = await render();
    expect(cards(html)[0]).toContain('data-etat="clean"');
    expect(html).toContain(BANNER);
  });

  it("aucune carte, aucun écart : le bandeau est affiché ; en anglais aussi", async () => {
    state.headers = await f.login("admin");
    expect(await render()).toContain(BANNER);
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    try {
      state.headers = await f.login("admin");
      expect(await render()).toContain("No differences: Xibo matches what Tevee published.");
    } finally {
      await db().update(users).set({ locale: "fr" }).where(eq(users.role, "admin"));
    }
  });
});

describe("T14m — seuil de 500 écarts (bornes 500 / 501)", () => {
  async function seed(n: number) {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    const now = Date.now();
    const rows = Array.from({ length: n }, (_, i) =>
      driftRow(s1!, f.ids.A, i, new Date(now - (n - i) * 60_000), i === n - 1 ? "T14m le plus récent" : `T14m écart ${i}`),
    );
    await db().insert(alerts).values(rows);
    state.headers = await f.login("admin");
    return render();
  }
  const driftCards = (html: string) => html.match(/data-testid="ecart"/g) ?? [];

  it("500 écarts : 500 cartes, pas de mention « Trop d'écarts »", async () => {
    const html = await seed(500);
    expect(driftCards(html)).toHaveLength(500);
    expect(html).toContain("T14m le plus récent");
    expect(html).not.toContain("Trop d'écarts");
    expect(html).not.toContain(BANNER);
  });

  it("501 écarts : 500 cartes seulement, la mention apparaît une fois ; le plus récent est caché", async () => {
    const html = await seed(501);
    expect(driftCards(html)).toHaveLength(500);
    expect(html.match(/Trop d'écarts/g)).toHaveLength(1);
    expect(html).toContain(MENTION);
    expect(html).not.toContain("T14m le plus récent");
  });
});
