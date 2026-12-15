// T40 : pages « introuvable » et « erreur imprévue » au nom de Tevee. Page →
// garde → session better-auth → base PGlite ; seuls `next/headers` et
// `next/navigation` sont simulés. Le code de réponse (404) et la page servie
// pour une adresse inconnue sont vérifiés dans un navigateur :
// e2e/pages-erreur.spec.ts.
import { readdir } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { LOCALES, type Locale } from "@/i18n/locales";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { campaigns, screens, users } from "@/server/db/schema";
import { findClientJargon } from "@/test-utils/jargon";
import GlobalError from "./global-error";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  cookieLocale: undefined as string | undefined,
}));

class NotFoundSignal extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) =>
      name === "tevee.langue" && state.cookieLocale ? { name, value: state.cookieLocale } : undefined,
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirection inattendue : ${url}`);
  },
  notFound: () => {
    throw new NotFoundSignal();
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const TEXTS = {
  fr: {
    title: "Page introuvable — Tevee Screens",
    heading: "Page introuvable",
    text: "Cette page n'existe pas ou n'est plus disponible. Vérifiez l'adresse, ou revenez à l'accueil.",
    home: "Revenir à l'accueil",
  },
  en: {
    title: "Page not found — Tevee Screens",
    heading: "Page not found",
    text: "This page doesn't exist or is no longer available. Check the address, or go back to the home page.",
    home: "Back to the home page",
  },
} as const;

let f: AuthFixture;
let screenB: string;
let campaignB: string;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const restaurantB = (await db.query.restaurants.findFirst({ where: (r, { eq: is }) => is(r.clientId, f.ids.B) }))!;
  const [screen] = await db
    .insert(screens)
    .values({ name: "Écran secret de B", clientId: f.ids.B, restaurantId: restaurantB.id, xiboDisplayId: 4001 })
    .returning();
  const [campaign] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.B, name: "Campagne secrète de B", frequency: "daily", startDate: "2026-12-01", mode: "rotation", allDay: true })
    .returning();
  screenB = screen!.id;
  campaignB = campaign!.id;
});
afterAll(async () => {
  await f.close();
});
beforeEach(() => {
  state.headers = new Headers();
  state.cookieLocale = undefined;
});

/** Texte visible : sans balises, entités décodées. */
function visible(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function notFoundPage(): Promise<{ html: string; title: unknown }> {
  const { default: NotFound, generateMetadata } = await import("./not-found");
  return { html: renderToStaticMarkup(await NotFound()), title: (await generateMetadata()).title };
}

function expectNotFoundPage(page: { html: string; title: unknown }, locale: Locale) {
  const t = TEXTS[locale];
  expect(page.title).toBe(t.title);
  expect(visible(page.html)).toBe(`tevee ${t.heading} ${t.text} ${t.home}`);
  expect(findClientJargon(visible(page.html))).toBeNull();
  // Un seul lien, vers l'accueil, haut de 48 px (min-h-12).
  expect(page.html.match(/<a /g)).toHaveLength(1);
  expect(page.html).toMatch(/<a [^>]*class="[^"]*\bmin-h-12\b[^"]*"[^>]*href="\/"|<a [^>]*href="\/"[^>]*class="[^"]*\bmin-h-12\b/);
}

describe("page introuvable", () => {
  it("sans être connecté : français par défaut, anglais avec le cookie de langue, aucune redirection", async () => {
    expectNotFoundPage(await notFoundPage(), "fr");
    state.cookieLocale = "en";
    expectNotFoundPage(await notFoundPage(), "en");
  });

  it.each(LOCALES)("connecté, compte en « %s » : la langue du compte compte, pas le cookie", async (locale) => {
    await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    state.cookieLocale = locale === "fr" ? "en" : "fr";
    expectNotFoundPage(await notFoundPage(), locale);
  });

  it.each([
    ["écran", () => import("./(client)/ecrans/[id]/page"), () => screenB],
    ["campagne", () => import("./(client)/campagnes/[id]/modifier/page"), () => campaignB],
  ] as const)("%s inexistant ou d'un autre client : même signal, même page, rien sur l'élément", async (_name, load, idOfB) => {
    await f.handle.db.update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.userA));
    const { default: Page } = (await load()) as {
      default: (props: { params: Promise<{ id: string }>; searchParams: Promise<object> }) => Promise<ReactElement>;
    };
    const open = async (id: string) => {
      state.headers = await f.login("a");
      const thrown = await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(thrown).toBeInstanceOf(NotFoundSignal);
      expect((thrown as Error).message).toBe("");
      return notFoundPage();
    };
    const missing = await open("00000000-0000-4000-8000-000000000000");
    const other = await open(idOfB());
    expect(other).toEqual(missing);
    expectNotFoundPage(other, "fr");
    // Preuve que l'élément existe bien : son propriétaire ne tombe pas sur « introuvable ».
    state.headers = await f.login("b");
    const own = await Page({ params: Promise.resolve({ id: idOfB() }), searchParams: Promise.resolve({}) }).then(
      () => "affichée",
      (error: unknown) => error,
    );
    expect(own).toBe("affichée");
  });

  it("un seul fichier pour toute l'app : aucune section ne peut répondre autrement", async () => {
    const files = await readdir("src/app", { recursive: true });
    const named = (pattern: RegExp) => files.filter((file) => pattern.test(file)).sort();
    expect(named(/(^|\/)(global-)?not-found\.tsx?$/)).toEqual(["not-found.tsx"]);
    expect(named(/(^|\/)error\.tsx?$/)).toEqual(["error.tsx"]);
  });
});

describe("textes de la page d'erreur", () => {
  it.each(LOCALES)("%s : remplis, sans jargon", (locale) => {
    expect(Object.keys(ERROR_PAGE_TEXTS[locale])).toEqual(Object.keys(ERROR_PAGE_TEXTS.fr));
    for (const text of Object.values(ERROR_PAGE_TEXTS[locale])) {
      expect(text.trim()).not.toBe("");
      expect(findClientJargon(text)).toBeNull();
    }
  });

  it("panne de la mise en page racine : les deux langues, sans l'erreur, sans style en ligne", () => {
    const html = renderToStaticMarkup(<GlobalError error={new Error("secret ECONNREFUSED")} retry={() => undefined} />);
    for (const locale of LOCALES) {
      const section = new RegExp(`<section lang="${locale}".*?</section>`).exec(html)![0];
      const t = ERROR_PAGE_TEXTS[locale];
      expect(visible(section)).toBe(`${t.heading} ${t.text} ${t.retry} ${t.home}`);
    }
    expect(html).not.toMatch(/secret|ECONNREFUSED|style=|<script/);
  });
});
