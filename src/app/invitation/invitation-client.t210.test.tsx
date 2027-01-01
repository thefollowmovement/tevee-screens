// @vitest-environment jsdom
// T210 — lien abîmé : un fragment non vide mais illisible (`#%`, encodage
// cassé, `decodeURIComponent` qui lève) affiche tout de suite « lien inconnu »,
// exactement comme le refus du serveur pour un jeton inconnu (FR, EN par le
// cookie de langue), SANS appel au serveur. Une page sans aucun jeton garde
// « Ouvrez le lien reçu par e-mail » ; un bon lien et le jeton déjà lu dans le
// document ne changent pas. La page entière est rendue (`page.tsx`), avec la
// vraie règle de langue ; nouveau document = modules relus (`vi.resetModules()`).
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";

const calls = vi.hoisted(() => ({
  lire: vi.fn(async (token: unknown): Promise<unknown> => {
    void token;
    return { state: "inconnue" };
  }),
  cookie: undefined as string | undefined,
}));
vi.mock("./actions", () => ({
  lireInvitation: calls.lire,
  accepterInvitation: async () => ({ status: "idle" }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && calls.cookie !== undefined ? { name, value: calls.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
// Vraie règle de la langue de la requête ; personne n'est connecté.
vi.mock("@/server/auth/next", () => ({ getCurrentSession: async () => null }));
vi.mock("../connexion/actions", () => ({ choisirLangue: async () => undefined }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));

const TOKEN = "Lien_abime-T210".padEnd(43, "t");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const BROKEN = ["#%", "#%E0%A4%A", "#abc%"] as const;
const LOCALES = [
  // Sans cookie : langue de la requête (français par défaut) ; cookie « en » : anglais.
  ["fr", undefined],
  ["en", "en"],
] as const satisfies readonly (readonly [Locale, string | undefined])[];

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const hidden = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const etat = () => document.querySelector("[data-etat]")?.getAttribute("data-etat");
const panelHtml = () => document.querySelector("[data-etat]")?.outerHTML;

/** Nouveau document (rechargement, nouvel onglet) : aucun jeton lu avant. */
function newDocument() {
  vi.resetModules();
}

/** Page du lien montée à neuf à cette adresse, dans le document en cours. */
async function open(addr: string, opts: { strict?: boolean } = {}) {
  cleanup();
  calls.lire.mockClear();
  window.history.replaceState(null, "", addr);
  const { default: Page } = await import("./page");
  const page = await Page();
  const view = render(opts.strict ? <StrictMode>{page}</StrictMode> : page);
  await settle();
  return view;
}

/** Rendu du refus du serveur pour un jeton inconnu, dans un document neuf. */
async function serverRefusal(): Promise<string | undefined> {
  newDocument();
  calls.lire.mockImplementation(async () => ({ state: "inconnue" }));
  await open(`/invitation#${TOKEN}`);
  expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
  expect(etat()).toBe("inconnue");
  return panelHtml();
}

beforeEach(() => {
  newDocument();
  document.documentElement.lang = "fr";
  calls.cookie = undefined;
  calls.lire.mockReset();
  calls.lire.mockImplementation(async () => VALID);
});
afterEach(() => {
  cleanup();
});

describe("T210 — fragment illisible : « lien inconnu », sans appel au serveur", () => {
  for (const [locale, cookie] of LOCALES) {
    it.each(BROKEN.flatMap((hash) => [false, true].map((strict) => [hash, strict] as const)))(
      `${locale} : /invitation%s (strict %s) → même page que le refus du serveur, zéro appel`,
      async (hash, strict) => {
        calls.cookie = cookie;
        const expected = await serverRefusal();
        newDocument();
        const { container } = await open(`/invitation${hash}`, { strict });
        expect(calls.lire).not.toHaveBeenCalled();
        expect(etat()).toBe("inconnue");
        expect(panelHtml()).toBe(expected);
        expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate(locale, "invitation.unknown.title"));
        expect(container.textContent).toContain(translate(locale, "invitation.unknown.text"));
        expect(container.textContent).not.toContain(translate(locale, "invitation.noLink.title"));
        const toLogin = screen.getByRole("link", { name: translate(locale, "invitation.toLogin") });
        expect(toLogin.getAttribute("href")).toBe("/connexion");
        expect(container.querySelector('input[type="password"]')).toBeNull();
        expect(hidden()).toBeUndefined();
        expect(document.documentElement.lang).toBe(locale);
        expect(address()).toBe("/invitation");
      },
    );
  }

  it("lien abîmé, puis page remontée dans le même document (choix de la langue) : toujours « lien inconnu », zéro appel", async () => {
    await open("/invitation#abc%", { strict: true });
    expect(etat()).toBe("inconnue");
    for (const strict of [false, true]) {
      await open("/invitation", { strict });
      expect(calls.lire).not.toHaveBeenCalled();
      expect(etat()).toBe("inconnue");
    }
  });

  it("lien abîmé, puis le bon lien ouvert dans le même onglet : le jeton est lu", async () => {
    await open("/invitation#%");
    expect(etat()).toBe("inconnue");
    await open(`/invitation#${TOKEN}`);
    expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });

  it("lien abîmé dans un document, puis nouveau document sans jeton : « sans lien » (rien gardé d'un autre document)", async () => {
    await open("/invitation#%");
    expect(etat()).toBe("inconnue");
    newDocument();
    await open("/invitation");
    expect(calls.lire).not.toHaveBeenCalled();
    expect(etat()).toBe("sans_lien");
  });

  it("ancienne forme /invitation/<jeton> : le jeton du chemin passe avant un fragment illisible", async () => {
    window.history.replaceState(null, "", `/invitation/${TOKEN}#%`);
    const { invitationScreen } = await import("./screen");
    render(await invitationScreen(TOKEN));
    await settle();
    expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });

  it("jeton déjà lu dans ce document, puis fragment illisible : le jeton lu est gardé (jamais oublié, T111)", async () => {
    await open(`/invitation#${TOKEN}`);
    await open("/invitation#%E0%A4%A");
    expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });
});

describe("T210 — ce qui ne change pas", () => {
  for (const [locale, cookie] of LOCALES) {
    it.each([false, true])(`${locale} : /invitation#%20%20 sans jeton lu avant → « Ouvrez le lien reçu par e-mail », zéro appel ; strict %s`, async (strict) => {
      calls.cookie = cookie;
      await open("/invitation#%20%20", { strict });
      expect(calls.lire).not.toHaveBeenCalled();
      expect(etat()).toBe("sans_lien");
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate(locale, "invitation.noLink.title"));
      expect(address()).toBe("/invitation");
    });
  }

  it("bon lien : lu une fois, formulaire avec le jeton, adresse effacée", async () => {
    await open(`/invitation#${TOKEN}`);
    expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("fr", "invitation.heading"));
    expect(address()).toBe("/invitation");
  });

  it("bon lien suivi d'ajouts d'un outil de suivi : même jeton lu", async () => {
    await open(`/invitation#${TOKEN}?utm_source=mail&x=%`);
    expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
    expect(etat()).toBe("valide");
  });

  it.each([false, true])("rechargement de la page après l'effacement de l'adresse (même document) : le jeton déjà lu est gardé ; strict %s", async (strict) => {
    await open(`/invitation#${TOKEN}`);
    await open("/invitation", { strict });
    expect(calls.lire.mock.calls.length).toBeGreaterThan(0);
    expect(calls.lire.mock.calls.every(([t]) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });
});
