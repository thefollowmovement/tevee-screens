// T100b — QA tour 3 : espaces insécables sur la page admin « Écarts avec Xibo »
// (/admin/ecarts). Vérifie le libellé accessible du bouton « Revérifier » en
// français ET en anglais, l'absence d'espace ordinaire avant « ; : ? ! » dans
// tout le texte français de la page (texte + aria-label), et que les noms
// saisis par l'utilisateur ne sont jamais réécrits. Même banc que
// ecarts-page.t13b.qa.test.tsx : page → garde → session better-auth → PGlite.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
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

const NBSP = "\u00a0";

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
    const [row] = await db.insert(screens).values({ xiboDisplayId: 9201, name: "QA 1" }).returning({ id: screens.id });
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

/** Écran rattaché au client A, avec un écart ouvert (message technique neutre). */
async function seed(name: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.A)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId: f.ids.A, restaurantId: r!.id, name }).where(eq(screens.id, screenId));
  await db().insert(alerts).values({
    clientId: f.ids.A,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qa-t100b`,
    details: { screenId, kind: "orphan_event", key: "qa-t100b", scope: "events" },
    message: "Detail technique neutre",
    createdAt: new Date(Date.now() - 60_000),
  });
}

/** Contenu des `<span class="sr-only">` à l'intérieur des boutons. */
function buttonSrOnly(html: string): string[] {
  return [...html.matchAll(/<button[^>]*>[^<]*<span class="sr-only">([^<]*)<\/span><\/button>/g)].map((m) => m[1]!);
}

/** Texte lisible (nœuds texte + aria-label), sans le <script> technique de React. */
function readableText(html: string): string {
  const noScript = html.replace(/<script[\s\S]*?<\/script>/g, "");
  const labels = [...noScript.matchAll(/aria-label="([^"]*)"/g)].map((m) => m[1]!);
  const text = noScript.replace(/<[^>]*>/g, "\n");
  return [text, ...labels]
    .join("\n")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

describe("QA T100b — espaces avant la ponctuation haute sur /admin/ecarts", () => {
  it("français : libellé accessible du bouton = espace insécable + « : » + nom complet", async () => {
    await seed("Vitrine");
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(html).toContain("Revérifier");
    expect(buttonSrOnly(html)).toEqual([`${NBSP}: Vitrine`]);
    expect(html).not.toContain('<span class="sr-only"> : Vitrine</span>');
  });

  it("français : aucune espace ordinaire avant « ; : ? ! » dans le texte de la page (hors données saisies)", async () => {
    await seed("Vitrine");
    state.headers = await f.login("admin");
    const html = await renderRaw();
    const text = readableText(html);
    expect(text).toContain(`Client${NBSP}: `);
    const offenders = text.split("\n").filter((line) => / [;:?!]/.test(line));
    expect(offenders).toEqual([]);
  });

  it("anglais : libellé accessible « : nom » sans espace avant les deux-points, ni insécable", async () => {
    await seed("Vitrine");
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(html).toContain("Check again");
    expect(buttonSrOnly(html)).toEqual([": Vitrine"]);
    expect(html).toContain("Client: ");
    // (L'insécable avant « AM/PM » des heures anglaises est voulue — T16a,
    // `tidy()` dans src/i18n/format.ts — et n'est pas visée ici.)
    expect(readableText(html)).not.toMatch(/[\u00a0 ][;:?!]/);
  });

  it("le nom saisi n'est pas réécrit : une espace ordinaire avant « : » ou « ? » dans le nom reste telle quelle", async () => {
    const name = "Bar : Terrasse ?";
    await seed(name);
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(buttonSrOnly(html)).toEqual([`${NBSP}: ${name}`]);
    expect(html).toContain(`>${name}</a>`);
  });

  it.each(["a", "b"] as const)("gérant %s : la page reste fermée (pas de libellé ni de nom d'écran)", async (who) => {
    await seed("Vitrine");
    state.headers = await f.login(who);
    const html = await renderRaw();
    expect(html).not.toContain("Vitrine");
    expect(buttonSrOnly(html)).toEqual([]);
  });
});
