// @vitest-environment jsdom
// T160 (QA, tour 1) — page du lien sans jeton et fragments bizarres.
// Essaie de casser : fragments (`#`, `#%`, `#%20`, `#%20abc`, `#abc%20`,
// `?…` / `&…` après des blancs, blancs Unicode), enchaînements dans un même
// document (lien lu → choix de la langue → page remontée → rechargement),
// ancienne forme `/invitation/<jeton>` puis rechargement, mode strict, panne
// du serveur, en-tête (logo + langue) sur la page « sans lien ».
// Nouveau document = module relu à neuf (`vi.resetModules()`).
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  read: [] as unknown[],
  result: null as unknown,
  fail: false,
}));
vi.mock("./actions", () => ({
  lireInvitation: async (token: unknown) => {
    calls.read.push(token);
    if (calls.fail) throw new Error("panne");
    return calls.result;
  },
  accepterInvitation: async () => ({ status: "idle" }),
}));

let InvitationClient: typeof InvitationClientType;
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}

const TOKEN = "QA_T160-premier".padEnd(43, "q");
const OTHER = "QA_T160-second".padEnd(43, "z");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const VALID_EN = { state: "valide", name: "Inès", email: "ines@example.com", locale: "en" };
const FRENCH = /[àâçéèêëîïôûùü]|\b(le|la|les|des|votre|vous|mot de passe|lien|rouvrez|adresse|connexion)\b/i;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const hidden = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const etat = () => document.querySelector("[data-etat]")?.getAttribute("data-etat");

type Opts = { pathToken?: string; strict?: boolean; locale?: Locale; localeChosen?: boolean; header?: boolean };
function page(opts: Opts): ReactElement {
  const el = (
    <InvitationClient
      locale={opts.locale ?? "fr"}
      localeChosen={opts.localeChosen ?? false}
      minLength={12}
      {...(opts.pathToken ? { pathToken: opts.pathToken } : {})}
      {...(opts.header ? { languageAction: async () => undefined } : {})}
    />
  );
  return opts.strict ? <StrictMode>{el}</StrictMode> : el;
}

/** Nouvelle page affichée (composant monté à neuf) à cette adresse, dans le document en cours. */
async function open(addr: string, opts: Opts = {}) {
  cleanup();
  calls.read.length = 0;
  window.history.replaceState(null, "", addr);
  const view = render(page(opts));
  await settle();
  return view;
}

beforeEach(async () => {
  calls.result = VALID;
  calls.fail = false;
  await newDocument();
});
afterEach(() => {
  cleanup();
  calls.read.length = 0;
});

describe("T160 QA — fragments, nouveau document", () => {
  it.each(["#", "#%20", "#%20%20%20", "#%09%0A%0D", "#%C2%A0", "#%E2%80%83", "#%EF%BB%BF", "#%E3%80%80", "#%20%20?abc=1", "#%20&x=1", "#?%20", "#&"])(
    "/invitation%s : vide → « sans lien », aucun appel",
    async (hash) => {
      for (const strict of [false, true]) {
        await newDocument();
        await open(`/invitation${hash}`, { strict });
        expect(calls.read, `${hash} strict ${strict}`).toEqual([]);
        expect(etat(), `${hash} strict ${strict}`).toBe("sans_lien");
        expect(hidden()).toBeUndefined();
        expect(document.querySelector("form")).toBeNull();
        expect(address()).toBe("/invitation");
      }
    },
  );

  // T210 : règle changée — illisible (lien abîmé) → « lien inconnu » (avant :
  // « sans lien »), toujours sans appel au serveur.
  it.each(["#%", "#%%", "#%2", "#%ZZ"])("/invitation%s : illisible → « lien inconnu », aucun appel", async (hash) => {
    for (const strict of [false, true]) {
      await newDocument();
      await open(`/invitation${hash}`, { strict });
      expect(calls.read, `${hash} strict ${strict}`).toEqual([]);
      expect(etat(), `${hash} strict ${strict}`).toBe("inconnue");
      expect(hidden()).toBeUndefined();
      expect(document.querySelector("form")).toBeNull();
      expect(address()).toBe("/invitation");
    }
  });

  it.each([
    ["#%20abc", " abc"],
    ["#abc%20", "abc "],
    ["#%20abc%20?utm=1", " abc "],
    ["#abc%20&x=%20", "abc "],
    ["#%3F", "?"],
    ["#%26", "&"],
    ["#%E2%80%8B", "\u200b"],
    ["#.", "."],
    ["#0", "0"],
  ])("/invitation%s : jeton non vide envoyé sans retouche (%j)", async (hash, expected) => {
    calls.result = { state: "inconnue" };
    for (const strict of [false, true]) {
      await newDocument();
      await open(`/invitation${hash}`, { strict });
      expect(calls.read.length).toBeGreaterThan(0);
      expect(calls.read.every((t) => t === expected), `${hash} strict ${strict}`).toBe(true);
      expect(etat()).toBe("inconnue");
      expect(address()).toBe("/invitation");
    }
  });

  it("espace brut dans le fragment (`# `, `#  ?x`) : compté comme vide", async () => {
    for (const hash of ["# ", "#  ?x", "#\t"]) {
      await newDocument();
      await open(`/invitation${hash}`);
      expect(calls.read, JSON.stringify(hash)).toEqual([]);
      expect(etat()).toBe("sans_lien");
    }
  });

  it("serveur en panne : aucun jeton → toujours « sans lien » (pas « indisponible »), jamais d'appel", async () => {
    calls.fail = true;
    await open("/invitation#%20", { strict: true });
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("sans_lien");
    await open(`/invitation#${TOKEN}`);
    expect(calls.read).toEqual([TOKEN]);
    expect(etat()).toBe("indisponible");
  });
});

describe("T160 QA — fragments après un jeton lu (même document)", () => {
  it.each(["", "#", "#%", "#%20", "#%20%20?utm=1", "#%C2%A0", "#%09&x", "#?utm=1"])(
    "jeton lu, puis /invitation%s : le jeton déjà lu est gardé",
    async (hash) => {
      await open(`/invitation#${TOKEN}`);
      await open(`/invitation${hash}`, { strict: true });
      expect(calls.read.length).toBeGreaterThan(0);
      expect(calls.read.every((t) => t === TOKEN), hash).toBe(true);
      expect(hidden()).toBe(TOKEN);
      expect(etat()).toBe("valide");
    },
  );

  it("jeton lu, puis fragment blanc, puis illisible, puis vide : toujours le même jeton (jamais oublié)", async () => {
    await open(`/invitation#${TOKEN}`);
    for (const hash of ["#%20", "#%", "", "#%09%20?x", ""]) {
      await open(`/invitation${hash}`);
      expect(calls.read, hash).toEqual([TOKEN]);
      expect(hidden(), hash).toBe(TOKEN);
    }
  });

  it("jeton lu, puis un autre jeton : le plus récent est relu ensuite", async () => {
    await open(`/invitation#${TOKEN}`);
    await open(`/invitation#${OTHER}`);
    expect(calls.read).toEqual([OTHER]);
    await open("/invitation#%20");
    expect(calls.read).toEqual([OTHER]);
    expect(hidden()).toBe(OTHER);
  });

  it("jeton lu, puis « #%20abc » : jeton modifié envoyé tel quel (pas le jeton lu)", async () => {
    await open(`/invitation#${TOKEN}`);
    calls.result = { state: "inconnue" };
    await open("/invitation#%20abc");
    expect(calls.read).toEqual([" abc"]);
    expect(etat()).toBe("inconnue");
  });

  it("« sans lien » d'abord, puis le lien ouvert dans le même onglet (page remontée) : le jeton est lu", async () => {
    await open("/invitation");
    expect(etat()).toBe("sans_lien");
    await open(`/invitation#${TOKEN}`);
    expect(calls.read).toEqual([TOKEN]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });
});

describe("T160 QA — enchaînements : lien lu → langue → page remontée → rechargement", () => {
  it.each([false, true])("fragment ; strict %s", async (strict) => {
    calls.result = VALID_EN;
    const view = await open(`/invitation#${TOKEN}`, { strict, header: true });
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(document.documentElement.lang).toBe("en");
    // Choix de la langue : la page est redessinée (même composant), langue choisie.
    calls.read.length = 0;
    view.rerender(page({ strict, header: true, locale: "fr", localeChosen: true }));
    await settle();
    expect(calls.read).toEqual([]);
    expect(hidden()).toBe(TOKEN);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("fr", "invitation.heading"));
    // Page remontée à neuf sur /invitation (même document) : le jeton est relu.
    await open("/invitation", { strict, header: true, locale: "fr", localeChosen: true });
    expect(calls.read.length).toBeGreaterThan(0);
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(hidden()).toBe(TOKEN);
    // Rechargement (nouveau document) : « sans lien », aucun appel, jamais le jeton d'avant.
    await newDocument();
    await open("/invitation", { strict, header: true, locale: "fr", localeChosen: true });
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("sans_lien");
    expect(hidden()).toBeUndefined();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it.each([false, true])("ancienne forme /invitation/<jeton>, refresh sans chemin, puis rechargement ; strict %s", async (strict) => {
    const view = await open(`/invitation/${TOKEN}`, { strict, pathToken: TOKEN, header: true });
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(address()).toBe("/invitation");
    // Rafraîchissement de la page après le choix de la langue : rendue sans `pathToken`.
    calls.read.length = 0;
    view.rerender(page({ strict, header: true, locale: "en", localeChosen: true }));
    await settle();
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
    // Rechargement de /invitation (l'adresse a été effacée) : nouveau document.
    await newDocument();
    await open(address(), { strict, header: true, locale: "en", localeChosen: true });
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("sans_lien");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("en", "invitation.noLink.title"));
  });
});

describe("T160 QA — page « sans lien » complète (en-tête compris)", () => {
  it.each(["fr", "en"] as const)("%s : logo, choix de langue, un seul titre, lien vers la connexion, `<html lang>`", async (locale) => {
    document.documentElement.lang = "fr";
    const { container } = await open("/invitation", { header: true, locale, localeChosen: true });
    expect(calls.read).toEqual([]);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate(locale, "invitation.noLink.title"));
    expect(container.textContent).toContain(translate(locale, "invitation.noLink.text"));
    expect(container.textContent).not.toContain(translate(locale, "invitation.unknown.title"));
    expect(container.textContent).not.toContain(translate(locale, "invitation.loading"));
    expect(screen.getByTestId("choix-langue")).toBeTruthy();
    const login = screen.getByRole("link", { name: translate(locale, "invitation.toLogin") });
    expect(login.getAttribute("href")).toBe("/connexion");
    expect(document.documentElement.lang).toBe(locale);
    if (locale === "en") {
      const clone = container.cloneNode(true) as HTMLElement;
      clone.querySelector('[data-testid="choix-langue"]')?.remove();
      expect(clone.textContent).not.toMatch(FRENCH);
    }
  });

  it("textes « sans lien » : FR et EN différents, propres (pas de « Lien inconnu »), points finaux", () => {
    for (const locale of ["fr", "en"] as const) {
      const title = translate(locale, "invitation.noLink.title");
      const text = translate(locale, "invitation.noLink.text");
      expect(title.trim()).toBe(title);
      expect(title).not.toMatch(/[.!]$/);
      expect(text).toMatch(/\.$/);
      expect(title).not.toBe(translate(locale, "invitation.unknown.title"));
    }
    expect(translate("fr", "invitation.noLink.title")).toMatch(/lien reçu par e-mail/);
    expect(translate("en", "invitation.noLink.title")).not.toBe(translate("fr", "invitation.noLink.title"));
  });
});
