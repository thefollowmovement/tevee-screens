// @vitest-environment jsdom
// T159 (QA) — langue de la page du lien, cas limites :
// - langue de la requête EN (personne connectée en anglais, sans cookie) et
//   invitation FR : tout en français, puis retour à « en » en quittant la page ;
// - pendant la lecture du lien (pas encore de réponse) : langue de la requête,
//   `<html lang>` inchangé ;
// - lien invalide, expiré, utilisé, remplacé, panne de lecture : langue de la
//   requête (jamais celle d'une invitation précédente) ;
// - cookie FR + invitation EN, cookie EN + invitation FR : le cookie fait foi ;
// - ordre réel avec React qui rend `<html lang>` (racine = document) : après un
//   choix de langue sur la page, la valeur de React gagne (pas de « fr » laissé
//   par le nettoyage de l'effet) ; au démontage, la valeur de React revient ;
// - sans action de langue : pas d'en-tête (tests de la partie lien seule) ;
// - rendu serveur de l'ancienne forme `/invitation/<jeton>` : un seul sélecteur ;
// - page rendue pour une personne déjà connectée sur ce navigateur, avec un
//   cookie de langue (choix fait sur la page) : le choix doit faire foi.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  result: { state: "inconnue" } as unknown,
  pending: false,
  fail: false,
  cookie: undefined as string | undefined,
  sessionLocale: undefined as string | undefined,
}));
vi.mock("./actions", () => ({
  lireInvitation: async () => {
    if (calls.pending) return new Promise(() => undefined);
    if (calls.fail) throw new Error("panne");
    return calls.result;
  },
  accepterInvitation: async () => ({ status: "idle" }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && calls.cookie !== undefined ? { name, value: calls.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
// Vraie règle de la langue de la requête (src/server/i18n/request.ts) ; seule la session est simulée.
vi.mock("@/server/auth/next", () => ({
  getCurrentSession: async () => (calls.sessionLocale === undefined ? null : { user: { locale: calls.sessionLocale } }),
}));
vi.mock("../connexion/actions", () => ({ choisirLangue: async () => undefined }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));

let InvitationClient: typeof InvitationClientType;
/** Nouveau document (T160) : module du lien relu à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}
beforeEach(newDocument);
const TOKEN = "Langue_QA_T159-abc".padEnd(43, "q");
const noop = async () => undefined;

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function open(props: { locale?: Locale; localeChosen?: boolean; withAction?: boolean } = {}) {
  window.history.replaceState(null, "", `/invitation#${TOKEN}`);
  const view = render(
    <InvitationClient
      locale={props.locale ?? "fr"}
      localeChosen={props.localeChosen ?? false}
      minLength={12}
      {...(props.withAction === false ? {} : { languageAction: noop })}
    />,
  );
  await flush();
  return view;
}

function pressedIn(root: ParentNode): string[] {
  const switcher = root.querySelector('[data-testid="choix-langue"]');
  if (!switcher) return [];
  return [...switcher.querySelectorAll("button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.value);
}

beforeEach(() => {
  document.documentElement.lang = "fr";
  calls.result = { state: "inconnue" };
  calls.pending = false;
  calls.fail = false;
  calls.cookie = undefined;
  calls.sessionLocale = undefined;
});
afterEach(() => {
  cleanup();
});

describe("T159 QA — sans cookie de langue", () => {
  it("langue de la requête EN (personne connectée en anglais), invitation FR : tout en français, retour à « en » en quittant", async () => {
    document.documentElement.lang = "en";
    calls.result = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
    const view = await open({ locale: "en" });
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect(pressedIn(document)).toEqual(["fr"]);
    expect(screen.getByRole("group", { name: translate("fr", "language.legend") })).toBeTruthy();
    expect(document.documentElement.lang).toBe("fr");
    view.unmount();
    expect(document.documentElement.lang).toBe("en");
  });

  it("pendant la lecture du lien : langue de la requête partout, <html lang> inchangé", async () => {
    calls.pending = true;
    await open();
    expect(screen.getByText(translate("fr", "invitation.loading"))).toBeTruthy();
    expect(pressedIn(document)).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });

  it("panne de lecture du lien (indisponible) : langue de la requête", async () => {
    calls.fail = true;
    document.documentElement.lang = "en";
    await open({ locale: "en" });
    expect(pressedIn(document)).toEqual(["en"]);
    expect(document.documentElement.lang).toBe("en");
  });

  it.each(["inconnue", "expiree", "utilisee", "remplacee"] as const)(
    "lien %s, langue de la requête EN : anglais (aucune langue d'invitation reprise)",
    async (state) => {
      document.documentElement.lang = "en";
      calls.result = { state };
      await open({ locale: "en" });
      expect(pressedIn(document)).toEqual(["en"]);
      expect(document.documentElement.lang).toBe("en");
    },
  );

  it("lien EN puis, dans le même document, un lien expiré : on revient à la langue de la requête", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const first = await open();
    expect(document.documentElement.lang).toBe("en");
    first.unmount();
    await newDocument();
    calls.result = { state: "expiree" };
    await open();
    expect(pressedIn(document)).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });

  it("sans action de langue (partie lien seule) : aucun sélecteur, mais la langue de l'invitation est suivie", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open({ withAction: false });
    expect(document.querySelector('[data-testid="choix-langue"]')).toBeNull();
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
  });

  it("un seul sélecteur et un seul logo dans le composant", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const view = await open();
    expect(view.container.querySelectorAll('[data-testid="choix-langue"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[aria-label="tevee"]')).toHaveLength(1);
    expect(within(view.container.querySelector('[data-testid="choix-langue"]') as HTMLElement).getAllByRole("button")).toHaveLength(2);
  });
});

describe("T159 QA — cookie de langue (choix fait sur la page) : il fait foi", () => {
  it.each([
    ["fr", "en"],
    ["en", "fr"],
    ["en", "en"],
    ["fr", "fr"],
  ] as const)("cookie %s, invitation %s : contenu, sélecteur et <html lang> dans la langue du cookie", async (cookie, invitation) => {
    document.documentElement.lang = cookie;
    calls.result = { state: "valide", name: "X", email: "x@example.com", locale: invitation };
    const view = await open({ locale: cookie, localeChosen: true });
    expect(screen.getByText(translate(cookie, "invitation.heading"))).toBeTruthy();
    expect(pressedIn(document)).toEqual([cookie]);
    expect(document.documentElement.lang).toBe(cookie);
    view.unmount();
    expect(document.documentElement.lang).toBe(cookie);
  });
});

// --- Ordre réel : React rend lui-même <html lang> (comme le layout racine) ----

function Page({ locale, localeChosen }: { locale: Locale; localeChosen: boolean }) {
  return (
    <html lang={locale}>
      <body>
        <InvitationClient locale={locale} localeChosen={localeChosen} minLength={12} languageAction={noop} />
      </body>
    </html>
  );
}
function Other({ locale }: { locale: Locale }) {
  return (
    <html lang={locale}>
      <body>
        <p>autre page</p>
      </body>
    </html>
  );
}

describe("T159 QA — <html lang> rendu par React (racine = document)", () => {
  async function mount(node: React.ReactNode) {
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const root = createRoot(document);
    await act(async () => {
      root.render(node);
    });
    await flush();
    return root;
  }

  it("invitation EN sans cookie, puis choix « English » (cookie, layout recalculé en « en ») : reste « en »", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const root = await mount(<Page locale="fr" localeChosen={false} />);
    try {
      expect(document.documentElement.lang).toBe("en");
      await act(async () => {
        root.render(<Page locale="en" localeChosen={true} />);
      });
      await flush();
      expect(document.documentElement.lang).toBe("en");
      expect(pressedIn(document)).toEqual(["en"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("invitation EN sans cookie, puis choix « Français » : « fr » partout", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const root = await mount(<Page locale="fr" localeChosen={false} />);
    try {
      expect(document.documentElement.lang).toBe("en");
      await act(async () => {
        root.render(<Page locale="fr" localeChosen={true} />);
      });
      await flush();
      expect(document.documentElement.lang).toBe("fr");
      expect(pressedIn(document)).toEqual(["fr"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("navigation vers une autre page (même layout) : <html lang> = valeur de React, pas celle de l'invitation", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const root = await mount(<Page locale="fr" localeChosen={false} />);
    try {
      expect(document.documentElement.lang).toBe("en");
      await act(async () => {
        root.render(<Other locale="fr" />);
      });
      expect(document.documentElement.lang).toBe("fr");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("invitation EN (requête FR), acceptée puis accueil de l'invitée en anglais (layout « en ») : « en », pas le « fr » d'avant", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const root = await mount(<Page locale="fr" localeChosen={false} />);
    try {
      expect(document.documentElement.lang).toBe("en");
      await act(async () => {
        root.render(<Other locale="en" />);
      });
      await flush();
      expect(document.documentElement.lang).toBe("en");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("navigation vers une autre page dont la langue change en même temps (connexion en anglais) : « en »", async () => {
    calls.result = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
    const root = await mount(<Page locale="en" localeChosen={false} />);
    try {
      expect(document.documentElement.lang).toBe("fr");
      await act(async () => {
        root.render(<Other locale="en" />);
      });
      expect(document.documentElement.lang).toBe("en");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

// --- Page complète (rendu serveur, sans JavaScript) ----------------------------

describe("T159 QA — page complète", () => {
  it("ancienne forme /invitation/<jeton>, sans JavaScript : un seul sélecteur, sur la langue de la requête", async () => {
    const { default: Page } = await import("./[jeton]/page");
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ jeton: TOKEN }) }));
    expect(html.match(/data-testid="choix-langue"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"/);
    expect(html).not.toContain(TOKEN);
  });

  it("cookie EN sans session, sans JavaScript : sélecteur sur English", async () => {
    calls.cookie = "en";
    const { default: Page } = await import("./page");
    const html = renderToStaticMarkup(await Page());
    expect(html).toMatch(/<button[^>]*value="en"[^>]*aria-pressed="true"/);
  });

  it("personne connectée (langue enregistrée FR) qui choisit « English » sur la page (cookie en), invitation EN : la page doit être en anglais", async () => {
    calls.sessionLocale = "fr";
    calls.cookie = "en";
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const { default: Page } = await import("./page");
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const view = render(await Page());
    await flush();
    expect(pressedIn(view.container)).toEqual(["en"]);
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
  });

  it("personne connectée (FR), invitation EN sans cookie : page en anglais ; un clic sur « English » (cookie en) ne doit pas la passer en français", async () => {
    calls.sessionLocale = "fr";
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const { default: Page } = await import("./page");
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const before = render(await Page());
    await flush();
    expect(pressedIn(before.container)).toEqual(["en"]);
    before.unmount();
    // `newDocument()` ne prouve pas ici la remise à zéro : le fragment qui suit
    // redonne le même jeton, la page l'aurait donc lu de toute façon. Il sert
    // seulement à repartir d'un module neuf (T210).
    await newDocument();
    // Le clic sur « English » pose le cookie « en » ; la page est recalculée.
    calls.cookie = "en";
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const { default: FreshPage } = await import("./page");
    const after = render(await FreshPage());
    await flush();
    expect(pressedIn(after.container)).toEqual(["en"]);
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
  });
});
