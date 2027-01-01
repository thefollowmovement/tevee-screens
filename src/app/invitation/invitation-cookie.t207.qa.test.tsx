// @vitest-environment jsdom
// T207 (QA) — page du lien d'invitation : cookie de langue illisible compté
// comme absent. Ici, le cookie arrive comme dans une vraie requête : un
// en-tête `Cookie` brut, lu par le VRAI lecteur de cookies de Next (celui de
// `cookies()`), avec la vraie règle de la langue de la requête
// (`getRequestLocale`) et la vraie action du choix de la langue
// (`choisirLangue`). Seules la session et la lecture du lien sont simulées.
//
// Règle attendue (backlog T207) : la valeur lue par Next est une langue connue
// (`isLocale`, casse comprise) → elle fait foi ; sinon (vide, inconnue,
// « EN », espaces, « en-US »…) → comme sans cookie : langue de la requête,
// puis, une fois le lien lu, langue de l'invitation. Les autres pages ne
// changent pas.
import { RequestCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isLocale, translate, type Locale } from "@/i18n";
import type { default as PathPageType, generateMetadata as generatePathMetadataType } from "./[jeton]/page";
import type { default as HashPageType, generateMetadata as generateMetadataType } from "./page";

const calls = vi.hoisted(() => ({
  /** En-tête `Cookie` brut de la requête (vide : aucun cookie). */
  header: "",
  result: { state: "inconnue" } as unknown,
  session: null as unknown,
  sent: [] as { langue: unknown; jeton: unknown }[],
  set: [] as { name: string; value: string; path: unknown }[],
  revalidated: 0,
}));

function requestHeaders(): Headers {
  return new Headers(calls.header === "" ? {} : { cookie: calls.header });
}

vi.mock("next/headers", () => ({
  headers: async () => requestHeaders(),
  cookies: async () => {
    // Même lecteur que `cookies()` de Next (RequestCookies sur l'en-tête de la requête).
    const jar = new RequestCookies(requestHeaders());
    return {
      get: (name: string) => jar.get(name),
      getAll: () => jar.getAll(),
      has: (name: string) => jar.has(name),
      set: (name: string, value: string, options?: { path?: string }) => {
        calls.set.push({ name, value, path: options?.path });
        // Le navigateur remplace le cookie (même nom, même chemin « / ») et le renvoie.
        const others = calls.header
          .split(/; */)
          .filter((pair) => pair !== "" && pair.split("=")[0] !== name);
        calls.header = [...others, `${name}=${encodeURIComponent(value)}`].join("; ");
      },
    };
  },
}));
vi.mock("./actions", () => ({
  lireInvitation: async () => calls.result,
  accepterInvitation: async (_prev: unknown, formData: FormData) => {
    calls.sent.push({ langue: formData.get("langue"), jeton: formData.get("jeton") });
    return { status: "idle" };
  },
}));
class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: () => {
    calls.revalidated += 1;
  },
  refresh: () => undefined,
}));
vi.mock("@/server/auth/next", () => ({
  getCurrentSession: async () => calls.session,
  getAuthService: () => {
    throw new Error("pas utilisé ici");
  },
  clientIp: () => "203.0.113.1",
}));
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
const TOKEN = "Cookie_QA_T207-abc".padEnd(43, "q");

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

function pressedIn(root: ParentNode): string[] {
  const switcher = root.querySelector('[data-testid="choix-langue"]');
  if (!switcher) return [];
  return [...switcher.querySelectorAll("button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.value);
}

/** Ouvre la page comme le navigateur : `<html lang>` vaut d'abord ce que le layout a rendu. */
async function openPage(form: "fragment" | "chemin" | "sans lien" = "fragment") {
  document.documentElement.lang = await getRequestLocale();
  const address = form === "fragment" ? `/invitation#${TOKEN}` : form === "chemin" ? `/invitation/${TOKEN}` : "/invitation";
  window.history.replaceState(null, "", address);
  const element = form === "chemin" ? await PathPage({ params: Promise.resolve({ jeton: TOKEN }) }) : await HashPage();
  const view = render(element);
  await flush();
  return view;
}

/** Tout ce que la personne voit ou envoie dans la langue `expected`, pour une invitation valable. */
async function expectValidPageIn(view: ReturnType<typeof render>, expected: Locale) {
  expect(screen.getByText(translate(expected, "invitation.heading"))).toBeTruthy();
  expect(screen.getByText(translate(expected, "invitation.hello", { name: "Ann" }))).toBeTruthy();
  expect(pressedIn(view.container)).toEqual([expected]);
  expect(screen.getByRole("group", { name: translate(expected, "language.legend") })).toBeTruthy();
  expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe(expected);
  expect(document.documentElement.lang).toBe(expected);
}

async function submitForm(view: ReturnType<typeof render>) {
  fireEvent.change(view.container.querySelector("#invitation-mot-de-passe")!, { target: { value: "Un-mot-de-passe-42" } });
  fireEvent.change(view.container.querySelector("#invitation-confirmation")!, { target: { value: "Un-mot-de-passe-42" } });
  await act(async () => {
    fireEvent.click(view.container.querySelector('[data-etat="valide"] form button[type="submit"]')!);
    await new Promise((r) => setTimeout(r, 0));
  });
}

const other = (l: Locale): Locale => (l === "fr" ? "en" : "fr");

/**
 * En-têtes `Cookie` bruts. `reads` : valeur que le lecteur de Next donne pour
 * `tevee.langue` (undefined : pas de cookie lu) ; `chosen` : la langue qui doit
 * faire foi (null : compté comme absent).
 */
const RAW: { label: string; header: string; reads: string | undefined; chosen: Locale | null }[] = [
  { label: "espace avant « en »", header: "tevee.langue= en", reads: " en", chosen: null },
  { label: "espace avant « fr »", header: "a=1; tevee.langue= fr", reads: " fr", chosen: null },
  { label: "« en-US »", header: "tevee.langue=en-US", reads: "en-US", chosen: null },
  { label: "« fr-FR »", header: "tevee.langue=fr-FR", reads: "fr-FR", chosen: null },
  { label: "« fr; » (le « ; » sépare les cookies : valeur « fr »)", header: "tevee.langue=fr;", reads: "fr", chosen: "fr" },
  { label: "« fr%3B » (décodé : « fr; »)", header: "tevee.langue=fr%3B", reads: "fr;", chosen: null },
  { label: "valeur très longue", header: `tevee.langue=${"en".repeat(2000)}`, reads: "en".repeat(2000), chosen: null },
  { label: "« %65n » (décodé par Next : « en »)", header: "tevee.langue=%65n", reads: "en", chosen: "en" },
  { label: "« %66%72 » (décodé par Next : « fr »)", header: "tevee.langue=%66%72", reads: "fr", chosen: "fr" },
  { label: "encodage cassé « %E0%A4%A »", header: "tevee.langue=%E0%A4%A", reads: undefined, chosen: null },
  { label: "« %20en » (décodé : « en » précédé d'une espace)", header: "tevee.langue=%20en", reads: " en", chosen: null },
  { label: "« \"en\" » entre guillemets", header: 'tevee.langue="en"', reads: '"en"', chosen: null },
  { label: "nom en capitales « TEVEE.LANGUE=en »", header: "TEVEE.LANGUE=en", reads: undefined, chosen: null },
  { label: "nom seul, sans « = »", header: "tevee.langue", reads: "true", chosen: null },
  { label: "« = » seul (vide)", header: "tevee.langue=", reads: "", chosen: null },
  { label: "« EN »", header: "tevee.langue=EN", reads: "EN", chosen: null },
  { label: "« de »", header: "x=y; tevee.langue=de; z=1", reads: "de", chosen: null },
  { label: "« en » parmi d'autres cookies", header: "x=y; tevee.langue=en; z=1", reads: "en", chosen: "en" },
  { label: "en double « de » puis « en » (le dernier lu par Next)", header: "tevee.langue=de; tevee.langue=en", reads: "en", chosen: "en" },
  { label: "en double « en » puis « de » (le dernier lu par Next)", header: "tevee.langue=en; tevee.langue=de", reads: "de", chosen: null },
  { label: "en double « fr » puis vide", header: "tevee.langue=fr; tevee.langue=", reads: "", chosen: null },
];

beforeEach(async () => {
  await newDocument();
  calls.header = "";
  calls.result = { state: "inconnue" };
  calls.session = null;
  calls.sent.length = 0;
  calls.set.length = 0;
  calls.revalidated = 0;
});
afterEach(() => {
  cleanup();
});

describe("T207 QA — le lecteur de cookies de Next lit bien ce que le tableau annonce", () => {
  it.each(RAW.map((c) => [c.label, c] as const))("%s", (_label, c) => {
    calls.header = c.header;
    expect(new RequestCookies(requestHeaders()).get("tevee.langue")?.value).toBe(c.reads);
    expect(isLocale(c.reads) ? c.reads : null).toBe(c.chosen);
  });
});

describe("T207 QA — en-tête Cookie brut, personne n'est connectée, invitation valable (/invitation#…)", () => {
  const CASES = RAW.flatMap((c) => (["fr", "en"] as const).map((invitation) => ({ c, invitation })));
  it.each(CASES.map(({ c, invitation }) => [`${c.label}, invitation ${invitation}`, c, invitation] as const))(
    "%s",
    async (_label, c, invitation) => {
      calls.header = c.header;
      calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: invitation };
      const expected = c.chosen ?? invitation;
      // Sans cookie lisible et sans session, la langue de la requête est le français (règle inchangée).
      const server = c.chosen ?? "fr";
      expect(await getRequestLocale()).toBe(server);
      const view = await openPage("fragment");
      await expectValidPageIn(view, expected);
      expect((await generateMetadata()).title).toBe(translate(server, "meta.invitation"));
      await submitForm(view);
      expect(calls.sent).toEqual([{ langue: expected, jeton: TOKEN }]);
      view.unmount();
      expect(document.documentElement.lang).toBe(server);
    },
  );

  it.each(RAW.filter((c) => c.chosen === null).map((c) => [c.label, c] as const))(
    "%s, sans JavaScript (rendu serveur seul) : langue de la requête, un seul bouton choisi",
    async (_label, c) => {
      calls.header = c.header;
      const html = renderToStaticMarkup(await HashPage());
      expect(html).toContain(translate("fr", "invitation.loading"));
      expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"/);
      expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    },
  );
});

describe("T207 QA — ancienne forme /invitation/<jeton>, en-tête Cookie brut", () => {
  it.each(RAW.map((c) => [c.label, c] as const))("%s, invitation en", async (_label, c) => {
    calls.header = c.header;
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const view = await openPage("chemin");
    await expectValidPageIn(view, c.chosen ?? "en");
    expect((await generatePathMetadata()).title).toBe(translate(c.chosen ?? "fr", "meta.invitation"));
    // Le jeton ne reste pas dans l'adresse (T111), même avec un cookie illisible.
    expect(window.location.pathname).toBe("/invitation");
  });
});

const TITLES = {
  expiree: "invitation.expired.title",
  inconnue: "invitation.unknown.title",
  utilisee: "invitation.used.title",
  remplacee: "invitation.replaced.title",
} as const;
const ILLEGIBLE = RAW.filter((c) => c.chosen === null);

describe("T207 QA — lien qui n'est pas valable, cookie illisible : langue de la requête (jamais une autre)", () => {
  const SESSIONS = [
    ["personne", null, "fr"],
    ["commerçant en", { user: { locale: "en", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false }, "en"],
    ["admin en dans l'espace d'un client", { user: { locale: "en", role: "admin" }, client: { id: "c-b", name: "B" }, actingAs: true }, "en"],
  ] as const;
  it.each(
    ILLEGIBLE.flatMap((c) =>
      SESSIONS.flatMap(([who, session, lang]) =>
        (["expiree", "inconnue", "utilisee", "remplacee"] as const).flatMap((s) =>
          (["fragment", "chemin"] as const).map((form) => [`${s}, ${who}, ${c.label}, ${form}`, c, session, lang, s, form] as const),
        ),
      ),
    ),
  )("%s", async (_label, c, session, lang, s, form) => {
    calls.header = c.header;
    calls.session = session;
    calls.result = { state: s };
    const view = await openPage(form);
    expect(pressedIn(view.container)).toEqual([lang]);
    expect(view.container.querySelector(`[data-etat="${s}"] h1`)?.textContent).toBe(translate(lang, TITLES[s]));
    expect(document.documentElement.lang).toBe(lang);
  });
});

describe("T207 QA — personne déjà connectée sur ce navigateur, cookie illisible", () => {
  const WHO = [
    ["commerçant fr", { user: { locale: "fr", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false }],
    ["commerçant en", { user: { locale: "en", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false }],
    ["admin fr dans l'espace d'un client", { user: { locale: "fr", role: "admin" }, client: { id: "c-b", name: "B" }, actingAs: true }],
    ["admin en dans l'espace d'un client", { user: { locale: "en", role: "admin" }, client: { id: "c-b", name: "B" }, actingAs: true }],
  ] as const;
  it.each(
    WHO.flatMap(([who, session]) =>
      ILLEGIBLE.flatMap((c) => (["fr", "en"] as const).map((invitation) => [`${who}, ${c.label}, invitation ${invitation}`, session, c, invitation] as const)),
    ),
  )("%s : avant la lecture, langue du compte ; après, langue de l'invitation ; au départ, la langue du compte revient", async (_l, session, c, invitation) => {
    calls.header = c.header;
    calls.session = session;
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: invitation };
    const account = session.user.locale;
    // Langue de la requête (layout, autres pages) : celle du compte, jamais le cookie.
    expect(await getRequestLocale()).toBe(account);
    const html = renderToStaticMarkup(await HashPage());
    expect(html).toMatch(new RegExp(`<button[^>]*value="${account}"[^>]*aria-pressed="true"`));
    expect(html).toContain(translate(account, "invitation.loading"));
    expect((await generateMetadata()).title).toBe(translate(account, "meta.invitation"));
    const view = await openPage("fragment");
    await expectValidPageIn(view, invitation);
    await submitForm(view);
    expect(calls.sent).toEqual([{ langue: invitation, jeton: TOKEN }]);
    view.unmount();
    expect(document.documentElement.lang).toBe(account);
  });

  it.each(WHO.map(([who, session]) => [who, session] as const))("%s, cookie « fr » ou « en » lisible : le cookie fait foi (inchangé)", async (_who, session) => {
    for (const chosen of ["fr", "en"] as const) {
      calls.header = `tevee.langue=${chosen}`;
      calls.session = session;
      calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: other(chosen) };
      const view = await openPage("fragment");
      await expectValidPageIn(view, chosen);
      expect((await generateMetadata()).title).toBe(translate(chosen, "meta.invitation"));
      view.unmount();
      cleanup();
      await newDocument();
    }
  });
});

describe("T207 QA — les autres pages ne changent pas avec un cookie illisible", () => {
  it.each(ILLEGIBLE.map((c) => [c.label, c] as const))("%s : connexion, layout et accueil comme avant (français, sans session)", async (_label, c) => {
    calls.header = c.header;
    expect(await getRequestLocale()).toBe("fr");
    const { default: ConnexionPage, generateMetadata: connexionMetadata } = await import("../connexion/page");
    const html = renderToStaticMarkup(await ConnexionPage());
    expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain(translate("fr", "login.heading"));
    expect((await connexionMetadata()).title).toBe(translate("fr", "meta.login"));
    const layout = renderToStaticMarkup(await RootLayout({ children: <p>autre page</p> } as never));
    expect(layout).toMatch(/^<html lang="fr"/);
    const { default: Home } = await import("../page");
    await expect(Home()).rejects.toMatchObject({ url: "/connexion" });
  });

  it.each(ILLEGIBLE.map((c) => [c.label, c] as const))("%s, commerçant en connecté : langue du compte partout, accueil /ecrans", async (_label, c) => {
    calls.header = c.header;
    calls.session = { user: { locale: "en", role: "client" }, client: { id: "c-a", name: "A" }, actingAs: false, ctx: { role: "client" } };
    expect(await getRequestLocale()).toBe("en");
    const layout = renderToStaticMarkup(await RootLayout({ children: <p>autre page</p> } as never));
    expect(layout).toMatch(/^<html lang="en"/);
  });

  it("cookie lisible « en » sans session : la connexion passe en anglais (inchangé)", async () => {
    calls.header = "tevee.langue=en";
    const { default: ConnexionPage } = await import("../connexion/page");
    const html = renderToStaticMarkup(await ConnexionPage());
    expect(html).toMatch(/<button[^>]*value="en"[^>]*aria-pressed="true"/);
    expect(html).toContain(translate("en", "login.heading"));
  });
});

describe("T207 QA — choisir une langue sur la page, puis recharger", () => {
  /** Clique un bouton du sélecteur : la VRAIE action `choisirLangue` pose le cookie. */
  async function choose(view: ReturnType<typeof render>, locale: Locale) {
    const button = view.container.querySelector(`[data-testid="choix-langue"] button[value="${locale}"]`) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(button);
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it.each([
    ["cookie « de », invitation en, choix Français", "tevee.langue=de", "en", "fr"],
    ["cookie vide, invitation fr, choix English", "tevee.langue=", "fr", "en"],
    ["cookie « EN », invitation en, choix Français", "tevee.langue=EN", "en", "fr"],
    ["cookie « en-US », invitation fr, choix English", "tevee.langue=en-US", "fr", "en"],
    ["cookie « %E0%A4%A » cassé, invitation en, choix Français", "tevee.langue=%E0%A4%A", "en", "fr"],
    ["cookies en double « en » puis « de », invitation en, choix Français", "tevee.langue=en; tevee.langue=de", "en", "fr"],
  ] as const)("%s : le choix remplace le cookie illisible et fait foi, rechargement compris", async (_label, header, invitation, chosen) => {
    calls.header = header;
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: invitation };
    const view = await openPage("fragment");
    await expectValidPageIn(view, invitation);

    await choose(view, chosen);
    expect(calls.set).toEqual([{ name: "tevee.langue", value: chosen, path: "/" }]);
    expect(calls.revalidated).toBe(1);
    expect(new RequestCookies(requestHeaders()).get("tevee.langue")?.value).toBe(chosen);

    // La page est redessinée dans la même réponse (même document, jeton gardé).
    view.rerender(await HashPage());
    await flush();
    await expectValidPageIn(view, chosen);
    expect((await generateMetadata()).title).toBe(translate(chosen, "meta.invitation"));
    await submitForm(view);
    expect(calls.sent).toEqual([{ langue: chosen, jeton: TOKEN }]);
    view.unmount();
    cleanup();

    // Rechargement (nouveau document, adresse déjà effacée) : « rouvrez le lien », dans la langue choisie.
    await newDocument();
    const reloaded = await openPage("sans lien");
    expect(reloaded.container.querySelector('[data-etat="sans_lien"] h1')?.textContent).toBe(translate(chosen, "invitation.noLink.title"));
    expect(pressedIn(reloaded.container)).toEqual([chosen]);
    expect(document.documentElement.lang).toBe(chosen);
    reloaded.unmount();
    cleanup();

    // Le lien de l'e-mail rouvert (nouveau document) : le choix fait toujours foi, même contre l'invitation.
    await newDocument();
    const again = await openPage("fragment");
    await expectValidPageIn(again, chosen);
  });
});
