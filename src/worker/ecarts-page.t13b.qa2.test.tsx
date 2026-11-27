// T13b — QA tour 2 : rendu de la page « Écarts avec Xibo » (/admin/ecarts) :
// pas de « Revérifier » sur une carte « Écran introuvable », mention exacte
// au-delà de 500 écarts (seuil), résultat « vérification partielle » affiché.
// Même banc que ecarts-page.t13b.qa.test.tsx : page → garde → session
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
        { xiboDisplayId: 9201, name: "QA2 1" },
        { xiboDisplayId: 9202, name: "QA2 2" },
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

const MENTION = "Trop d'écarts ouverts : seuls les 500 plus anciens sont affichés.";

describe("QA T13b tour 2 — carte « Écran introuvable »", () => {
  it("pas de bouton « Revérifier » sur la carte d'un écran supprimé ; présent sur les autres", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    const ghost = "00000000-0000-4000-8000-00000000dead";
    await db()
      .insert(alerts)
      .values([
        driftRow(ghost, f.ids.A, 1, new Date(Date.now() - 2 * 3_600_000)),
        driftRow(s1!, f.ids.A, 2, new Date(Date.now() - 3_600_000)),
      ]);
    state.headers = await f.login("admin");
    const html = await render();
    const [first, second] = cards(html);
    expect(first).toContain("Écran introuvable");
    expect(first).not.toContain("Revérifier");
    expect(first).not.toContain('name="screenId"');
    expect(second).toContain("Vitrine");
    expect(second).toMatch(/>Revérifier<span class="sr-only"> : Vitrine<\/span><\/button>/);
  });
});

describe("QA T13b tour 2 — seuil de 500 écarts", () => {
  async function seed(n: number) {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    const now = Date.now();
    // i = 0 : le plus ancien ; i = n - 1 : le plus récent.
    const rows = Array.from({ length: n }, (_, i) =>
      driftRow(s1!, f.ids.A, i, new Date(now - (n - i) * 60_000), i === 0 ? "QA2 le plus ancien" : i === n - 1 ? "QA2 le plus récent" : `QA2 écart ${i}`),
    );
    await db().insert(alerts).values(rows);
    state.headers = await f.login("admin");
    return render();
  }

  it("499 écarts : tous affichés, pas de mention", async () => {
    const html = await seed(499);
    expect(html).not.toContain("Trop d'écarts");
    expect(html).toContain("QA2 le plus ancien");
    expect(html).toContain("QA2 le plus récent");
  });

  it("501 écarts : mention exacte ; le plus ancien affiché, le plus récent non", async () => {
    const html = await seed(501);
    expect(html).toContain(MENTION);
    expect(html.match(/Trop d'écarts/g)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`<p role="status"[^>]*>${MENTION}</p>`));
    expect(html).toContain("QA2 le plus ancien");
    expect(html).not.toContain("QA2 le plus récent");
    expect(html.match(/<details/g)).toHaveLength(500);
  });

  // Seuil exact : avec exactement 500 écarts ouverts, rien n'est caché, mais la
  // mention « Trop d'écarts ouverts » s'affiche quand même (`>=` sur la
  // limite, sans lire une 501e ligne). Phrase encore vraie (les 500 affichés
  // sont bien les plus anciens), donc non bloquant ; constat consigné.
  it("500 écarts exactement : tous affichés ; la mention apparaît (constat, non bloquant)", async () => {
    const html = await seed(500);
    expect(html).toContain("QA2 le plus ancien");
    expect(html).toContain("QA2 le plus récent");
    expect(html).toContain(MENTION);
  });
});

describe("QA T13b tour 2 — résultat « vérification partielle » sur la page", () => {
  async function partialCheck(drifts: number) {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    const finishedAt = new Date(Date.now() - 60_000);
    await db().insert(jobs).values({
      type: "reconcile",
      clientId: f.ids.A,
      createdByRole: "admin",
      payload: { screenId: s1, result: { outcome: "checked", drifts, partial: true } },
      status: "succeeded",
      createdAt: new Date(finishedAt.getTime() - 5_000),
      finishedAt,
    });
    return s1!;
  }

  it("partielle avec un écart ouvert : texte complet sur la carte, l'écart est listé", async () => {
    const s1 = await partialCheck(1);
    await db().insert(alerts).values(driftRow(s1, f.ids.A, 1, new Date(Date.now() - 3_600_000)));
    state.headers = await f.login("admin");
    const [card, other] = cards(await render());
    expect(other).toBeUndefined();
    expect(card).toContain('data-etat="partial"');
    expect(card).toMatch(
      /Revérifié à \d{2}:\d{2} : vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication en échec ou élément manquant\)\. 1 écart toujours présent\./,
    );
    expect(card).not.toMatch(/: aucun écart\./);
    expect(card.match(/<details/g)).toHaveLength(1);
  });

  it("partielle sans écart ouvert : la carte reste affichée avec « Aucun écart sur la partie comparée »", async () => {
    await partialCheck(0);
    state.headers = await f.login("admin");
    const [card] = cards(await render());
    expect(card).toContain('data-etat="partial"');
    expect(card).toContain("Aucun écart sur la partie comparée.");
  });

  // DÉFAUT (non bloquant) : seule carte = une vérification PARTIELLE sans écart
  // ouvert. La page affiche aussi en tête « Aucun écart : Xibo correspond à ce
  // que Tevee a publié. » (openCount === 0), ce qui contredit la carte juste
  // en dessous (« une partie de l'écran n'a pas pu être comparée »). Même chose
  // avec une revérification « Vérification impossible : Xibo n'a pas répondu ».
  // Attendu : pas de phrase « Xibo correspond » quand une carte dit le contraire.
  it.fails("partielle sans écart : pas de bandeau « Xibo correspond à ce que Tevee a publié »", async () => {
    await partialCheck(0);
    state.headers = await f.login("admin");
    const html = await render();
    expect(cards(html)).toHaveLength(1);
    expect(html).not.toContain("Xibo correspond à ce que Tevee a publié");
  });
});
