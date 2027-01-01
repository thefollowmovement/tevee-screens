// @vitest-environment jsdom
// T210 QA — cas limites du lien abîmé. Un fragment non vide que
// `decodeURIComponent` refuse doit donner « lien inconnu » (même rendu que le
// refus du serveur, FR et EN), SANS AUCUNE action serveur (ni lecture du lien,
// ni acceptation, ni choix de la langue). À l'inverse, un fragment qui se
// décode (même bizarre : `%00`, `%C3%A9`) reste un jeton envoyé au serveur, et
// un fragment vide ou fait de blancs reste « sans lien ». Page entière rendue
// (`page.tsx`) ; nouveau document = modules relus (`vi.resetModules()`).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";

const calls = vi.hoisted(() => ({
  lire: vi.fn(async (token: unknown): Promise<unknown> => {
    void token;
    return { state: "inconnue" };
  }),
  accepter: vi.fn(async (): Promise<unknown> => ({ status: "idle" })),
  langue: vi.fn(async (formData: FormData): Promise<void> => {
    void formData;
  }),
  cookie: undefined as string | undefined,
}));
vi.mock("./actions", () => ({
  lireInvitation: calls.lire,
  accepterInvitation: calls.accepter,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && calls.cookie !== undefined ? { name, value: calls.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/server/auth/next", () => ({ getCurrentSession: async () => null }));
vi.mock("../connexion/actions", () => ({ choisirLangue: calls.langue }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));

const TOKEN = "Lien_QA-T210".padEnd(43, "q");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const LOCALES = [
  ["fr", undefined],
  ["en", "en"],
] as const satisfies readonly (readonly [Locale, string | undefined])[];

/** Fragments que `decodeURIComponent` refuse (vérifié plus bas, un par un). */
const BROKEN = [
  "#%C3", // début d'un caractère UTF-8 sans la suite
  "#%C3%28", // suite invalide
  "#%c3%28", // même chose en minuscules
  "#%uD800", // ancienne notation `escape()`
  "#%ED%A0%80", // demi-caractère (substitut isolé) encodé
  "#%E9", // « é » en Latin-1 (ancien logiciel de messagerie)
  "#%G0", // chiffres hexadécimaux invalides
  "#%%",
  "#%e0%a4%a", // encodage coupé, minuscules
  `#${TOKEN}%E0`, // bon jeton suivi d'un morceau cassé
  `#%${TOKEN}`, // « % » collé devant le jeton
  "#%20%", // blancs autour d'un illisible
  "#%20%C3%20",
  "#%09%0A%",
  "#%?utm_source=mail", // illisible, puis ajouts d'un outil de suivi
  "#abc%&x=1",
  "#%C3?utm=%20",
  `#${"A".repeat(8000)}%`, // très long
  `#${"%".repeat(4000)}`,
] as const;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const hidden = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const etat = () => document.querySelector("[data-etat]")?.getAttribute("data-etat");
const panelHtml = () => document.querySelector("[data-etat]")?.outerHTML;
const serverCalls = () => calls.lire.mock.calls.length + calls.accepter.mock.calls.length + calls.langue.mock.calls.length;

function newDocument() {
  vi.resetModules();
}

async function open(addr: string, opts: { strict?: boolean; pathToken?: string } = {}) {
  cleanup();
  calls.lire.mockClear();
  calls.accepter.mockClear();
  calls.langue.mockClear();
  window.history.replaceState(null, "", addr);
  let page;
  if (opts.pathToken === undefined) {
    const { default: Page } = await import("./page");
    page = await Page();
  } else {
    const { default: OldPage } = await import("./[jeton]/page");
    page = await OldPage({ params: Promise.resolve({ jeton: opts.pathToken }) });
  }
  const view = render(opts.strict ? <StrictMode>{page}</StrictMode> : page);
  await settle();
  return view;
}

async function serverRefusal(): Promise<string | undefined> {
  newDocument();
  const before = calls.lire.getMockImplementation();
  calls.lire.mockImplementation(async () => ({ state: "inconnue" }));
  await open(`/invitation#${TOKEN}`);
  expect(calls.lire.mock.calls).toEqual([[TOKEN]]);
  expect(etat()).toBe("inconnue");
  const html = panelHtml();
  if (before) calls.lire.mockImplementation(before);
  return html;
}

beforeEach(() => {
  newDocument();
  document.documentElement.lang = "fr";
  calls.cookie = undefined;
  calls.lire.mockReset();
  calls.lire.mockImplementation(async () => VALID);
  calls.accepter.mockClear();
  calls.langue.mockClear();
});
afterEach(() => {
  cleanup();
});

describe("T210 QA — la liste des fragments testés est bien illisible", () => {
  it.each(BROKEN.map((h) => [h.length > 40 ? `${h.slice(0, 20)}… (${h.length})` : h, h] as const))("%s : decodeURIComponent refuse", (_name, hash) => {
    const raw = hash.replace(/^#/, "").split(/[?&]/, 1)[0] ?? "";
    expect(raw).not.toBe("");
    expect(() => decodeURIComponent(raw)).toThrow(URIError);
  });
});

describe("T210 QA — autres fragments illisibles : « lien inconnu », zéro action serveur", () => {
  for (const [locale, cookie] of LOCALES) {
    it.each(BROKEN.flatMap((hash) => [false, true].map((strict) => [hash.length > 40 ? `${hash.slice(0, 20)}… (${hash.length})` : hash, strict, hash] as const)))(
      `${locale} : /invitation%s (strict %s) → même rendu que le refus du serveur`,
      async (_name, strict, hash) => {
        calls.cookie = cookie;
        const expected = await serverRefusal();
        newDocument();
        const { container } = await open(`/invitation${hash}`, { strict });
        expect(serverCalls()).toBe(0);
        expect(etat()).toBe("inconnue");
        expect(panelHtml()).toBe(expected);
        expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate(locale, "invitation.unknown.title"));
        expect(container.textContent).not.toContain(translate(locale, "invitation.noLink.title"));
        expect(container.querySelector('input[type="password"]')).toBeNull();
        expect(hidden()).toBeUndefined();
        expect(document.documentElement.lang).toBe(locale);
        expect(address()).toBe("/invitation");
      },
    );
  }
});

describe("T210 QA — fragments qui se décodent : ce ne sont pas des liens abîmés", () => {
  it.each([
    ["#%00", "\u0000"],
    ["#%C3%A9", "é"],
    ["#%F0%9F%98%80", "\u{1F600}"],
    [`#${TOKEN}%25`, `${TOKEN}%`],
  ])("/invitation%s : le serveur est interrogé une fois avec le texte décodé", async (hash, decoded) => {
    calls.lire.mockImplementation(async () => ({ state: "inconnue" }));
    await open(`/invitation${hash}`);
    expect(calls.lire.mock.calls).toEqual([[decoded]]);
    expect(etat()).toBe("inconnue");
  });

  it.each(["#%20", "#%20%20%09", "#?%", "#&%C3", "#?utm=%"])("/invitation%s : vide ou seulement des blancs avant `?`/`&` → « sans lien », zéro appel", async (hash) => {
    await open(`/invitation${hash}`);
    expect(serverCalls()).toBe(0);
    expect(etat()).toBe("sans_lien");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("fr", "invitation.noLink.title"));
  });
});

describe("T210 QA — même document", () => {
  it("lien abîmé (FR), clic sur « English », page remontée avec le cookie « en » : « lien inconnu » en anglais, aucune lecture du lien", async () => {
    await open("/invitation#%C3%28");
    expect(etat()).toBe("inconnue");
    fireEvent.click(screen.getByRole("button", { name: "English" }));
    await settle();
    // Seule action serveur attendue : le choix de la langue, sans jeton.
    expect(calls.langue).toHaveBeenCalledTimes(1);
    const sent = calls.langue.mock.calls[0]![0];
    expect(sent.get("langue")).toBe("en");
    expect(sent.get("jeton")).toBeNull();
    expect(calls.lire).not.toHaveBeenCalled();
    expect(calls.accepter).not.toHaveBeenCalled();
    calls.cookie = "en";
    for (const strict of [false, true]) {
      await open("/invitation", { strict });
      expect(serverCalls()).toBe(0);
      expect(etat()).toBe("inconnue");
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(translate("en", "invitation.unknown.title"));
      expect(document.documentElement.lang).toBe("en");
    }
  });

  it("lien abîmé, puis fragment fait seulement de blancs : reste « lien inconnu » (le lien abîmé est retenu), zéro appel", async () => {
    await open("/invitation#%uD800");
    await open("/invitation#%20%20", { strict: true });
    expect(serverCalls()).toBe(0);
    expect(etat()).toBe("inconnue");
  });

  it("lien abîmé, bon lien, puis page remontée sans fragment : le jeton lu l'emporte (formulaire)", async () => {
    await open("/invitation#%C3");
    expect(etat()).toBe("inconnue");
    await open(`/invitation#${TOKEN}`);
    await open("/invitation", { strict: true });
    expect(calls.lire.mock.calls.length).toBeGreaterThan(0);
    expect(calls.lire.mock.calls.every(([t]) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });

  it("jeton lu, puis plusieurs liens abîmés de suite (strict) : le jeton lu est toujours gardé, jamais « lien inconnu »", async () => {
    await open(`/invitation#${TOKEN}`);
    for (const hash of ["#%", "#%C3%28", `#${"A".repeat(8000)}%`]) {
      await open(`/invitation${hash}`, { strict: true });
      expect(calls.lire.mock.calls.every(([t]) => t === TOKEN)).toBe(true);
      expect(etat()).toBe("valide");
      expect(hidden()).toBe(TOKEN);
    }
  });

  it("lien abîmé, puis nouveau document avec un fragment fait de blancs : « sans lien » (rien gardé)", async () => {
    await open("/invitation#%E9");
    newDocument();
    await open("/invitation#%20");
    expect(serverCalls()).toBe(0);
    expect(etat()).toBe("sans_lien");
  });
});

describe("T210 QA — ancienne forme /invitation/<jeton> suivie d'un fragment illisible", () => {
  it.each([false, true])("le jeton du chemin est lu, formulaire ; page remontée ensuite sur /invitation : jeton gardé ; strict %s", async (strict) => {
    await open(`/invitation/${TOKEN}#%C3%28`, { pathToken: TOKEN, strict });
    expect(calls.lire.mock.calls.length).toBeGreaterThan(0);
    expect(calls.lire.mock.calls.every(([t]) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
    expect(address()).toBe("/invitation");
    await open("/invitation", { strict });
    expect(calls.lire.mock.calls.every(([t]) => t === TOKEN)).toBe(true);
    expect(etat()).toBe("valide");
    expect(hidden()).toBe(TOKEN);
  });
});
