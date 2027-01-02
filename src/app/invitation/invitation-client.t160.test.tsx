// @vitest-environment jsdom
// T160 — page du lien sans aucun jeton (ni chemin, ni fragment, ni jeton déjà
// lu dans ce document : page rechargée après l'effacement de l'adresse) :
// message « Ouvrez le lien reçu par e-mail » (FR, EN), sans demander l'état
// au serveur pour un jeton vide. Fragment fait seulement de blancs : compté
// comme vide (le jeton déjà lu est gardé) ; un vrai jeton n'est pas retouché.
// Un nouveau document est simulé en rechargeant le module (`vi.resetModules()`).
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  read: [] as unknown[],
  result: { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" } as unknown,
}));
vi.mock("./actions", () => ({
  lireInvitation: async (token: unknown) => {
    calls.read.push(token);
    return calls.result;
  },
  accepterInvitation: async () => ({ status: "idle" }),
}));

let InvitationClient: typeof InvitationClientType;
/** Nouveau document (rechargement, nouvel onglet) : module relu à neuf, aucun jeton lu. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}

const TOKEN = "Sans_lien-T160".padEnd(43, "s");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const FRENCH = /[àâçéèêëîïôûùü]|\b(le|la|les|des|votre|vous|mot de passe|lien|rouvrez|adresse)\b/i;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const hidden = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const etat = () => document.querySelector("[data-etat]")?.getAttribute("data-etat");

async function open(addr: string, opts: { pathToken?: string; strict?: boolean; locale?: Locale } = {}) {
  cleanup();
  calls.read.length = 0;
  window.history.replaceState(null, "", addr);
  const page = (
    <InvitationClient locale={opts.locale ?? "fr"} localeChosen={false} minLength={12} {...(opts.pathToken ? { pathToken: opts.pathToken } : {})} />
  );
  const view = render(opts.strict ? <StrictMode>{page}</StrictMode> : page);
  await settle();
  return view;
}

beforeEach(newDocument);
afterEach(() => {
  cleanup();
  calls.read.length = 0;
  calls.result = VALID;
});

describe("T160 — aucun jeton : « Ouvrez le lien reçu par e-mail », sans appel au serveur", () => {
  it.each([false, true])("rechargement de /invitation (nouveau document) en français ; strict %s", async (strict) => {
    const { container } = await open("/invitation", { strict });
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("sans_lien");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("fr", "invitation.noLink.title"));
    expect(container.textContent).toContain(translate("fr", "invitation.noLink.text"));
    expect(container.textContent).not.toContain(translate("fr", "invitation.unknown.title"));
    expect(screen.getByRole("link").getAttribute("href")).toBe("/connexion");
    expect(container.querySelector("form")).toBeNull();
    expect(address()).toBe("/invitation");
  });

  it.each([false, true])("même cas en anglais : textes anglais, aucun mot français ; strict %s", async (strict) => {
    const { container } = await open("/invitation", { strict, locale: "en" });
    expect(calls.read).toEqual([]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("en", "invitation.noLink.title"));
    expect(container.textContent).toContain(translate("en", "invitation.noLink.text"));
    expect(screen.getByRole("link").textContent).toBe(translate("en", "invitation.toLogin"));
    expect(container.textContent).not.toMatch(FRENCH);
  });

  it.each(["", "#", "#?utm_source=mail", "#&x", "?utm=1", "?utm=1#", "#%20%20", "#%09", "#%20?utm=1", "#%0A%20"])(
    "nouveau document, adresse /invitation%s : aucun appel, message « sans lien »",
    async (suffix) => {
      await open(`/invitation${suffix}`);
      expect(calls.read).toEqual([]);
      expect(etat()).toBe("sans_lien");
      expect(address()).toBe("/invitation");
    },
  );

  // T210 : règle changée — un fragment illisible (lien abîmé) donne « lien
  // inconnu » (avant : « sans lien »), toujours sans appel au serveur.
  it.each(["#%", "#%E0%A4%A"])("nouveau document, adresse /invitation%s : aucun appel, message « lien inconnu »", async (suffix) => {
    await open(`/invitation${suffix}`);
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("inconnue");
    expect(address()).toBe("/invitation");
  });

  it("ancienne forme /invitation/<jeton> : le jeton du chemin est lu (pas de message « sans lien »)", async () => {
    await open(`/invitation/${TOKEN}`, { pathToken: TOKEN });
    expect(calls.read).toEqual([TOKEN]);
    expect(etat()).toBe("valide");
  });

  it("jeton lu, puis nouveau document sur /invitation : « sans lien », jamais le jeton d'avant", async () => {
    await open(`/invitation#${TOKEN}`);
    expect(calls.read).toEqual([TOKEN]);
    await newDocument();
    await open("/invitation");
    expect(calls.read).toEqual([]);
    expect(etat()).toBe("sans_lien");
    expect(hidden()).toBeUndefined();
  });

  it("jeton lu, puis remontage dans le même document : le jeton est relu (pas de message « sans lien »)", async () => {
    await open(`/invitation#${TOKEN}`);
    await open("/invitation");
    expect(calls.read).toEqual([TOKEN]);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });
});

describe("T160 — fragment fait seulement de blancs", () => {
  it.each([
    ["#%20%20", false],
    ["#%20%20", true],
    ["#%09", false],
    ["#%09", true],
    ["#%20?utm=1", false],
    ["#%0A%0D%20", false],
  ] as const)("jeton lu, puis /invitation%s (strict %s) : le jeton déjà lu est gardé", async (hash, strict) => {
    await open(`/invitation#${TOKEN}`);
    await open(`/invitation${hash}`, { strict });
    expect(calls.read.length).toBeGreaterThan(0);
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(hidden()).toBe(TOKEN);
    expect(address()).toBe("/invitation");
  });

  it.each([
    [`#%20${TOKEN}`, ` ${TOKEN}`],
    [`#${TOKEN}%20`, `${TOKEN} `],
    [`#%09${TOKEN}%09`, `\t${TOKEN}\t`],
    ["#%20x%20", " x "],
  ])("jeton non vide %j : envoyé sans retouche (%j), blancs compris", async (hash, expected) => {
    calls.result = { state: "inconnue" };
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([expected]);
    expect(etat()).toBe("inconnue");
  });
});

describe("T160 — module de production", () => {
  it("n'exporte plus de fonction réservée aux tests", async () => {
    const mod = await import("./invitation-client");
    // T210 : seule l'absence compte (un nouvel export ordinaire reste permis).
    expect(mod).not.toHaveProperty("forgetReadTokenForTests");
    expect(Object.keys(mod).filter((name) => name.includes("ForTests"))).toEqual([]);
  });
});
