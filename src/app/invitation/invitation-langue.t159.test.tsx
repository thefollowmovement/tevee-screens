// @vitest-environment jsdom
// T159 — langue de la page du lien : sans cookie de langue, la page s'affiche
// dans la langue de l'invitation ; le sélecteur de langue montre alors cette
// langue comme choisie et `<html lang>` la suit (dans le navigateur, après la
// lecture du lien). Un choix fait sur la page (cookie) fait toujours foi. Sans
// JavaScript (rendu serveur), rien ne change : langue de la requête.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  result: { state: "inconnue" } as unknown,
  chosen: [] as unknown[],
  cookie: undefined as string | undefined,
}));
vi.mock("./actions", () => ({
  lireInvitation: async () => calls.result,
  accepterInvitation: async () => ({ status: "idle" }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && calls.cookie !== undefined ? { name, value: calls.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/server/i18n/request", () => ({ getRequestLocale: async () => "fr" }));
vi.mock("../connexion/actions", () => ({ choisirLangue: async () => undefined }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));

let InvitationClient: typeof InvitationClientType;
/** Nouveau document (T160) : module du lien relu à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}
beforeEach(newDocument);
const TOKEN = "Langue_T159-abc".padEnd(43, "z");

const languageAction = async (formData: FormData) => {
  calls.chosen.push(formData.get("langue"));
};

async function open(props: { locale?: Locale; localeChosen?: boolean } = {}) {
  window.history.replaceState(null, "", `/invitation#${TOKEN}`);
  const view = render(
    <InvitationClient locale={props.locale ?? "fr"} localeChosen={props.localeChosen ?? false} minLength={12} languageAction={languageAction} />,
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return view;
}

/** Bouton de langue marqué comme choisi (`aria-pressed`). */
function pressed(): string[] {
  const switcher = screen.getByTestId("choix-langue");
  return within(switcher)
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => b.getAttribute("value") ?? "");
}

beforeEach(() => {
  // Valeur rendue par le layout (langue de la requête, ici sans cookie).
  document.documentElement.lang = "fr";
});
afterEach(() => {
  cleanup();
  calls.result = { state: "inconnue" };
  calls.chosen.length = 0;
  calls.cookie = undefined;
});

describe("T159 — langue de l'invitation, aucun cookie de langue", () => {
  it("invitation en anglais : contenu, sélecteur (English choisi) et <html lang> en anglais", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open();
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect(pressed()).toEqual(["en"]);
    expect(screen.getByRole("group", { name: translate("en", "language.legend") })).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
  });

  it("démontage (autre page) : <html lang> revient à la valeur du layout", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const view = await open();
    expect(document.documentElement.lang).toBe("en");
    view.unmount();
    expect(document.documentElement.lang).toBe("fr");
  });

  it("invitation en français : sélecteur sur Français, <html lang> inchangé", async () => {
    calls.result = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
    await open();
    expect(pressed()).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });

  it.each(["inconnue", "expiree", "utilisee", "remplacee"] as const)("lien %s (pas de langue d'invitation) : langue de la requête partout", async (state) => {
    calls.result = { state };
    await open();
    expect(pressed()).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });

  it("choisir une langue sur la page : vrai bouton d'envoi, la langue choisie part à l'action", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open();
    const french = within(screen.getByTestId("choix-langue")).getByRole("button", { name: "Français" });
    expect(french.tagName).toBe("BUTTON");
    expect(french.getAttribute("type")).toBe("submit");
    expect(french.className).toContain("min-h-11");
    expect(french.className).toContain("min-w-11");
    await act(async () => {
      fireEvent.click(french);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls.chosen).toEqual(["fr"]);
  });
});

describe("T159 — langue choisie sur la page (cookie) : elle fait foi", () => {
  it("cookie français, invitation en anglais : contenu, sélecteur et <html lang> en français", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open({ locale: "fr", localeChosen: true });
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect(pressed()).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });

  it("cookie anglais, invitation en français : tout en anglais (le layout a déjà posé en)", async () => {
    document.documentElement.lang = "en";
    calls.result = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
    const view = await open({ locale: "en", localeChosen: true });
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect(pressed()).toEqual(["en"]);
    expect(document.documentElement.lang).toBe("en");
    view.unmount();
    expect(document.documentElement.lang).toBe("en");
  });

  it("choix fait après l'affichage (la page est redessinée avec le cookie) : la langue choisie l'emporte", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const view = await open();
    expect(document.documentElement.lang).toBe("en");
    view.rerender(<InvitationClient locale="fr" localeChosen={true} minLength={12} languageAction={languageAction} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect(pressed()).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });
});

describe("T159 — sans JavaScript (rendu serveur) : inchangé", () => {
  it("la page rend un seul sélecteur, sur la langue de la requête, avec ses vrais boutons", async () => {
    const { default: InvitationPage } = await import("./page");
    const html = renderToStaticMarkup(await InvitationPage());
    expect(html.match(/data-testid="choix-langue"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/<button[^>]*value="en"[^>]*aria-pressed="false"/);
    expect(html).toContain(translate("fr", "invitation.loading"));
    expect(html).toContain('aria-label="tevee"');
  });

  it("composant seul, rendu serveur, invitation en anglais pas encore lue : langue de la requête", () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const html = renderToStaticMarkup(<InvitationClient locale="fr" localeChosen={false} minLength={12} languageAction={languageAction} />);
    expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"/);
    expect(html).toContain(translate("fr", "invitation.loading"));
  });
});

describe("T159 tour 2 — cookie de langue et personne déjà connectée (langue de la requête FR)", () => {
  it.each([
    ["cookie en, invitation fr", "en", "fr", "en"],
    ["cookie fr, invitation en", "fr", "en", "fr"],
  ] as const)("%s : la page, le sélecteur, le titre et la langue envoyée à l'acceptation suivent le cookie", async (_label, cookie, invitation, expected) => {
    calls.cookie = cookie;
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: invitation };
    const { default: Page, generateMetadata } = await import("./page");
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const view = render(await Page());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(pressed()).toEqual([expected]);
    expect(screen.getByText(translate(expected, "invitation.heading"))).toBeTruthy();
    expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe(expected);
    expect(document.documentElement.lang).toBe(expected);
    expect((await generateMetadata()).title).toBe(translate(expected, "meta.invitation"));
  });

  // T207 : remplace l'ancien cas « cookie illisible (valeur inconnue → français) »,
  // qui comptait un tel cookie comme un choix. Mêmes attentes, sauf le titre de
  // l'onglet : le serveur ne voit pas le jeton (`#`), il garde la langue de la requête.
  it.each([
    ["cookie illisible « de », invitation en", "de"],
    ["cookie vide, invitation en", ""],
    ["cookie « EN » (isLocale distingue la casse : pas une langue connue), invitation en", "EN"],
  ] as const)("%s : compté comme absent, la page, le sélecteur et la langue envoyée suivent l'invitation", async (_label, cookie) => {
    calls.cookie = cookie;
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const { default: Page, generateMetadata } = await import("./page");
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const view = render(await Page());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(pressed()).toEqual(["en"]);
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect((await generateMetadata()).title).toBe(translate("fr", "meta.invitation"));
  });

  it("sans cookie : langue de la requête, puis celle de l'invitation (inchangé)", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    const { default: Page } = await import("./page");
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const view = render(await Page());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(pressed()).toEqual(["en"]);
    expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe("en");
  });
});
