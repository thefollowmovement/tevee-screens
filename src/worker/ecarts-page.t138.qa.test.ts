// QA T138 — page admin « Écarts avec Xibo » (/admin/ecarts) rendue côté
// serveur : revérification en échec en base dont la raison se réduit au début
// « Vérification impossible : » → le bandeau du résultat affiche le message
// générique, en français et en anglais, jamais le début en double ; une raison
// avec du texte est citée une fois. Les gérants A et B n'ouvrent pas la page.
// Même banc que ecarts-page.t100b.qa.test.tsx : page → garde → session
// better-auth → PGlite. Seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés.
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

const NB = "\u00a0";
const NNB = "\u202f";
const GENERIC_FR = `Vérification impossible pour le moment${NB}: réessayez dans quelques minutes.`;
const GENERIC_EN = "Check failed: try again in a few minutes.";

let f: AuthFixture;
let screenId = "";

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
  await db.update(users).set({ active: true, locale: "fr" });
  const existing = await db.select({ id: screens.id }).from(screens).orderBy(screens.xiboDisplayId);
  if (existing.length > 0) {
    screenId = existing[0]!.id;
  } else {
    const [row] = await db.insert(screens).values({ xiboDisplayId: 9381, name: "QA 1" }).returning({ id: screens.id });
    screenId = row!.id;
  }
});

const db = () => f.handle.db;

async function renderRaw(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  try {
    return renderToStaticMarkup((await page()) as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

/** Écran du client A avec un écart ouvert et une revérification en échec dont la raison est `error`. */
async function seed(error: string | null) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.A)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId: f.ids.A, restaurantId: r!.id, name: "Vitrine" }).where(eq(screens.id, screenId));
  await db().insert(alerts).values({
    clientId: f.ids.A,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qa-t138`,
    details: { screenId, kind: "orphan_event", key: "qa-t138", scope: "events" },
    message: "Detail technique neutre",
    createdAt: new Date(Date.now() - 120_000),
  });
  await db().insert(jobs).values({
    type: "reconcile",
    clientId: f.ids.A,
    status: "failed",
    createdByRole: "admin",
    payload: { screenId },
    error,
    finishedAt: new Date(Date.now() - 30_000),
  });
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Texte des bandeaux « résultat de la vérification » de la page. */
function results(html: string): string[] {
  return [...html.matchAll(/<p[^>]*data-testid="resultat-verification"[^>]*>([\s\S]*?)<\/p>/g)].map((m) =>
    decode(m[1]!.replace(/<[^>]*>/g, "")),
  );
}

describe("QA T138 — page « Écarts avec Xibo » : raison réduite au début", () => {
  it.each([
    ["espace ordinaire", "Vérification impossible :"],
    ["insécable", `Vérification impossible${NB}:`],
    ["fine insécable + espace", `Vérification impossible${NNB}: `],
    ["saut de ligne après", "Vérification impossible :\n"],
  ])("français (%s) : message générique, une seule fois « Vérification impossible »", async (_label, error) => {
    await seed(error);
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(results(html)).toEqual([GENERIC_FR]);
    expect(html).toContain('data-etat="failed"');
    expect(html.split("Vérification impossible").length - 1).toBe(1);
    expect(html).not.toMatch(/Vérification impossible(&nbsp;|[ \u00a0\u202f]): Vérification impossible/);
  });

  it("anglais : message générique, aucun texte français de la raison", async () => {
    await seed(`Vérification impossible${NB}:`);
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(results(html)).toEqual([GENERIC_EN]);
    expect(html).not.toContain("Vérification");
  });

  it("raison avec du texte : citée une fois, début retiré", async () => {
    await seed("Vérification impossible : délai dépassé");
    state.headers = await f.login("admin");
    expect(results(await renderRaw())).toEqual([`Vérification impossible${NB}: délai dépassé`]);
  });

  it("raison absente : « Xibo n'a pas répondu » (inchangé)", async () => {
    await seed(null);
    state.headers = await f.login("admin");
    expect(results(await renderRaw())).toEqual([`Vérification impossible${NB}: Xibo n'a pas répondu, réessayez dans quelques minutes.`]);
  });

  it.each(["a", "b"] as const)("gérant %s : la page reste fermée (ni nom d'écran ni résultat)", async (who) => {
    await seed("Vérification impossible :");
    state.headers = await f.login(who);
    const html = await renderRaw();
    expect(html).not.toContain("Vitrine");
    expect(results(html)).toEqual([]);
    expect(html).not.toContain("réessayez dans quelques minutes");
  });
});
