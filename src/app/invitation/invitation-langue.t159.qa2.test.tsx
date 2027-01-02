// @vitest-environment jsdom
// T159 (QA, tour 2) — langue de la page du lien, correctif « le cookie fait foi
// même connecté ». Page complète (`/invitation` et `/invitation/<jeton>`),
// vraie règle de la langue de la requête (`getRequestLocale`), seule la
// session est simulée. Matrice :
//   personne sur ce navigateur : personne / commerçant FR / commerçant EN /
//     admin FR ou EN entré dans l'espace d'un client ;
//   cookie de langue : absent / fr / en / illisible (« de », vide, « EN ») ;
//     depuis T207, un cookie illisible compte comme absent ;
//   invitation : fr / en ;
// vérifie le contenu, le sélecteur, `<html lang>` (et sa valeur rendue au
// démontage), le titre de l'onglet, la langue envoyée à l'acceptation ;
// lien expiré, inconnu, panne de lecture ; et que la langue de la requête
// (donc les autres pages, layout compris) n'est pas changée par le cookie
// quand quelqu'un est connecté.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { default as PathPageType, generateMetadata as generatePathMetadataType } from "./[jeton]/page";
import type { default as HashPageType, generateMetadata as generateMetadataType } from "./page";

type Who = "personne" | "commerçant fr" | "commerçant en" | "admin fr dans un espace" | "admin en dans un espace";

const calls = vi.hoisted(() => ({
  result: { state: "inconnue" } as unknown,
  fail: false,
  cookie: undefined as string | undefined,
  session: null as unknown,
  sent: [] as { langue: unknown; jeton: unknown }[],
}));
vi.mock("./actions", () => ({
  lireInvitation: async () => {
    if (calls.fail) throw new Error("panne");
    return calls.result;
  },
  accepterInvitation: async (_prev: unknown, formData: FormData) => {
    calls.sent.push({ langue: formData.get("langue"), jeton: formData.get("jeton") });
    return { status: "idle" };
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && calls.cookie !== undefined ? { name, value: calls.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/server/auth/next", () => ({ getCurrentSession: async () => calls.session }));
vi.mock("../connexion/actions", () => ({ choisirLangue: async () => undefined }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));
vi.mock("next/font/local", () => ({ default: () => ({ className: "police", variable: "var", style: {} }) }));

const { getRequestLocale } = await import("@/server/i18n/request");
const { default: RootLayout } = await import("../layout");
let HashPage: typeof HashPageType;
let generateMetadata: typeof generateMetadataType;
let PathPage: typeof PathPageType;
let generatePathMetadata: typeof generatePathMetadataType;
/** Nouveau document (T160) : pages du lien relues à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ default: HashPage, generateMetadata } = await import("./page"));
  ({ default: PathPage, generateMetadata: generatePathMetadata } = await import("./[jeton]/page"));
}
const TOKEN = "Langue_QA2_T159-xyz".padEnd(43, "w");

function sessionOf(who: Who): unknown {
  switch (who) {
    case "personne":
      return null;
    case "commerçant fr":
      return { user: { locale: "fr", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false };
    case "commerçant en":
      return { user: { locale: "en", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false };
    case "admin fr dans un espace":
      return { user: { locale: "fr", role: "admin" }, client: { id: "c-b", name: "B" }, actingAs: true };
    case "admin en dans un espace":
      return { user: { locale: "en", role: "admin" }, client: { id: "c-b", name: "B" }, actingAs: true };
  }
}
const accountLocale = (who: Who): Locale | undefined => (sessionOf(who) as { user: { locale: Locale } } | null)?.user.locale;

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

function pressedIn(root: ParentNode): string[] {
  const switcher = root.querySelector('[data-testid="choix-langue"]');
  if (!switcher) return [];
  return [...switcher.querySelectorAll("button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.value);
}

/** Ouvre la page complète, comme le navigateur : `<html lang>` vaut d'abord ce que le layout a rendu. */
async function openPage(form: "fragment" | "chemin") {
  document.documentElement.lang = await getRequestLocale();
  window.history.replaceState(null, "", form === "fragment" ? `/invitation#${TOKEN}` : `/invitation/${TOKEN}`);
  const element = form === "fragment" ? await HashPage() : await PathPage({ params: Promise.resolve({ jeton: TOKEN }) });
  const view = render(element);
  await flush();
  return view;
}

const WHO: Who[] = ["personne", "commerçant fr", "commerçant en", "admin fr dans un espace", "admin en dans un espace"];
const COOKIES: { label: string; value: string | undefined; locale: Locale | null }[] = [
  { label: "sans cookie", value: undefined, locale: null },
  { label: "cookie fr", value: "fr", locale: "fr" },
  { label: "cookie en", value: "en", locale: "en" },
  // T207 : un cookie qui n'est pas une langue connue (`isLocale`, casse comprise)
  // compte comme absent (avant : choix du français).
  { label: "cookie illisible « de »", value: "de", locale: null },
  { label: "cookie vide", value: "", locale: null },
  { label: "cookie « EN » (casse)", value: "EN", locale: null },
];
const INVITATIONS: Locale[] = ["fr", "en"];

const MATRIX = WHO.flatMap((who) =>
  COOKIES.flatMap((cookie) =>
    INVITATIONS.map((invitation) => {
      // Règle attendue (brief T159 + tour 2, T207) : cookie lisible → sa langue ;
      // sinon, une fois le lien lu, celle de l'invitation.
      const expected: Locale = cookie.locale ?? invitation;
      // Avant la lecture du lien et dans le titre (côté serveur, le jeton est inconnu) :
      // cookie lisible → sa langue ; sinon la langue de la requête.
      const server: Locale = cookie.locale ?? accountLocale(who) ?? "fr";
      return { who, cookie, invitation, expected, server };
    }),
  ),
);

beforeEach(async () => {
  await newDocument();
  calls.result = { state: "inconnue" };
  calls.fail = false;
  calls.cookie = undefined;
  calls.session = null;
  calls.sent.length = 0;
});
afterEach(() => {
  cleanup();
});

describe("T159 QA2 — matrice personne connectée × cookie × invitation, page /invitation#…", () => {
  it.each(MATRIX.map((m) => [`${m.who}, ${m.cookie.label}, invitation ${m.invitation}`, m] as const))(
    "%s",
    async (_label, m) => {
      calls.session = sessionOf(m.who);
      calls.cookie = m.cookie.value;
      calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: m.invitation };
      const layoutLang = await getRequestLocale();
      const view = await openPage("fragment");

      expect(screen.getByText(translate(m.expected, "invitation.heading"))).toBeTruthy();
      expect(screen.getByText(translate(m.expected, "invitation.hello", { name: "Ann" }))).toBeTruthy();
      expect(pressedIn(view.container)).toEqual([m.expected]);
      expect(screen.getByRole("group", { name: translate(m.expected, "language.legend") })).toBeTruthy();
      expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe(m.expected);
      expect(document.documentElement.lang).toBe(m.expected);
      expect((await generateMetadata()).title).toBe(translate(m.server, "meta.invitation"));
      expect((await generateMetadata()).referrer).toBe("no-referrer");

      // Langue réellement envoyée à l'acceptation : celle de la page affichée.
      fireEvent.change(view.container.querySelector("#invitation-mot-de-passe")!, { target: { value: "Un-mot-de-passe-42" } });
      fireEvent.change(view.container.querySelector("#invitation-confirmation")!, { target: { value: "Un-mot-de-passe-42" } });
      await act(async () => {
        fireEvent.click(view.container.querySelector('[data-etat="valide"] form button[type="submit"]')!);
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(calls.sent).toEqual([{ langue: m.expected, jeton: TOKEN }]);

      // En quittant la page : la valeur rendue par le layout (langue de la requête) revient.
      view.unmount();
      expect(document.documentElement.lang).toBe(layoutLang);
    },
  );
});

describe("T159 QA2 — même matrice, ancienne forme /invitation/<jeton>", () => {
  it.each(MATRIX.map((m) => [`${m.who}, ${m.cookie.label}, invitation ${m.invitation}`, m] as const))(
    "%s",
    async (_label, m) => {
      calls.session = sessionOf(m.who);
      calls.cookie = m.cookie.value;
      calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: m.invitation };
      const view = await openPage("chemin");
      expect(screen.getByText(translate(m.expected, "invitation.heading"))).toBeTruthy();
      expect(pressedIn(view.container)).toEqual([m.expected]);
      expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe(m.expected);
      expect(document.documentElement.lang).toBe(m.expected);
      expect((await generatePathMetadata()).title).toBe(translate(m.server, "meta.invitation"));
    },
  );
});

const TITLES = {
  expiree: "invitation.expired.title",
  inconnue: "invitation.unknown.title",
  utilisee: "invitation.used.title",
  remplacee: "invitation.replaced.title",
} as const;

describe("T159 QA2 — lien qui n'est pas valable, ou lecture en panne : jamais une langue d'invitation", () => {
  const CASES = WHO.flatMap((who) => COOKIES.map((cookie) => ({ who, cookie, expected: cookie.locale ?? accountLocale(who) ?? "fr" })));
  it.each(
    CASES.flatMap((c) => (["expiree", "inconnue", "utilisee", "remplacee", "panne"] as const).map((s) => [`${s}, ${c.who}, ${c.cookie.label}`, c, s] as const)),
  )("%s", async (_label, c, s) => {
    calls.session = sessionOf(c.who);
    calls.cookie = c.cookie.value;
    if (s === "panne") calls.fail = true;
    else calls.result = { state: s };
    const view = await openPage("fragment");
    expect(pressedIn(view.container)).toEqual([c.expected]);
    expect(document.documentElement.lang).toBe(c.expected);
    if (s === "panne") expect(screen.getByText(translate(c.expected, "invitation.unavailable"))).toBeTruthy();
    else expect(view.container.querySelector(`[data-etat="${s}"] h1`)?.textContent).toBe(translate(c.expected, TITLES[s]));
  });
});

describe("T159 QA2 — sans JavaScript (rendu serveur seul)", () => {
  it.each(MATRIX.filter((m) => m.invitation === "en").map((m) => [`${m.who}, ${m.cookie.label}`, m] as const))(
    "%s : chargement et sélecteur dans la langue du cookie, sinon celle de la requête",
    async (_label, m) => {
      calls.session = sessionOf(m.who);
      calls.cookie = m.cookie.value;
      const html = renderToStaticMarkup(await HashPage());
      expect(html).toContain(translate(m.server, "invitation.loading"));
      expect(html).toMatch(new RegExp(`<button[^>]*value="${m.server}"[^>]*aria-pressed="true"`));
      expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    },
  );
});

describe("T159 QA2 — les autres pages ne prennent pas le cookie à la place de la langue du compte", () => {
  it.each([
    ["commerçant fr", "en", "fr"],
    ["commerçant en", "fr", "en"],
    ["admin fr dans un espace", "en", "fr"],
    ["admin en dans un espace", "fr", "en"],
    ["commerçant en", "de", "en"],
    ["personne", "en", "en"],
    ["personne", "de", "fr"],
    ["personne", undefined, "fr"],
  ] as const)("%s, cookie %s : langue de la requête %s, layout `<html lang>` aussi", async (who, cookie, expected) => {
    calls.session = sessionOf(who);
    calls.cookie = cookie;
    expect(await getRequestLocale()).toBe(expected);
    const html = renderToStaticMarkup(await RootLayout({ children: <p>autre page</p> } as never));
    expect(html).toMatch(new RegExp(`^<html lang="${expected}"`));
  });

  it("session illisible (base en panne) : la langue retombe sur le cookie, comme avant", async () => {
    vi.doMock("@/server/auth/next", () => ({ getCurrentSession: async () => Promise.reject(new Error("panne")) }));
    vi.resetModules();
    calls.cookie = "en";
    const { getRequestLocale: fresh } = await import("@/server/i18n/request");
    expect(await fresh()).toBe("en");
    vi.doUnmock("@/server/auth/next");
    vi.resetModules();
  });
});
