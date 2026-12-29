// @vitest-environment node
// T111 QA tour 2 — le jeton gardé dans le module (`lastReadToken`) ne doit
// jamais passer par le rendu serveur : cette variable est partagée par tous
// les visiteurs du même processus serveur. Scénario simulé dans un seul
// processus : un navigateur (document jsdom monté à la main) lit le jeton A,
// puis le serveur rend les deux pages du lien (`/invitation` et l'ancienne
// forme `/invitation/<B>`) pour un autre visiteur, sans aucun `window`
// (un accès au navigateur pendant le rendu lèverait une erreur) : le HTML ne
// contient jamais A. Enfin, le rendu serveur n'a rien écrit dans la variable :
// le document du premier visiteur relit toujours A, pas B.
// @ts-expect-error -- jsdom sans types installés dans le projet (comme mot-de-passe.t52.qa) ; seul le constructeur sert, typé par `Jsdom` ci-dessous.
import { JSDOM as UntypedJsdom } from "jsdom";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";

const calls = vi.hoisted(() => ({ read: [] as unknown[] }));
vi.mock("./actions", () => ({
  lireInvitation: async (token: unknown) => {
    calls.read.push(token);
    return { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
  },
  accepterInvitation: async () => ({ status: "idle" }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock("@/server/i18n/request", () => ({ getRequestLocale: async () => "fr" }));
vi.mock("../connexion/actions", () => ({ choisirLangue: async () => undefined }));
vi.mock("@/server/auth/better-auth", () => ({ PASSWORD_MIN_LENGTH: 12 }));

// Seul type utilisé ici : constructeur et fenêtre du navigateur simulé.
type Jsdom = new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
const JSDOM = UntypedJsdom as Jsdom;

const TOKEN_A = "Premier_visiteur-AAA".padEnd(43, "a");
const TOKEN_B = "Second_visiteur-BBB".padEnd(43, "b");
const GLOBALS = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
const g = globalThis as unknown as Record<string, unknown>;

/** Monte la page du lien dans un « navigateur » jsdom, puis retire tout le navigateur. */
async function browserVisit(url: string, pathToken?: string) {
  const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", { url });
  const saved = GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true, writable: true });
  g.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const { createRoot } = await import("react-dom/client");
    const { InvitationClient } = await import("./invitation-client");
    const root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root.render(<InvitationClient locale="fr" localeChosen={false} minLength={12} {...(pathToken ? { pathToken } : {})} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const hidden = (dom.window.document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
    const address = `${dom.window.location.pathname}${dom.window.location.hash}`;
    const etat = dom.window.document.querySelector("[data-etat]")?.getAttribute("data-etat");
    await act(async () => root.unmount());
    return { hidden, address, etat };
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete g[k];
    }
    dom.window.close();
  }
}

async function serverHtml() {
  expect(typeof (globalThis as { window?: unknown }).window).toBe("undefined");
  const { default: InvitationPage } = await import("./page");
  const { default: OldLinkPage } = await import("./[jeton]/page");
  return {
    plain: renderToStaticMarkup(await InvitationPage()),
    oldForm: renderToStaticMarkup(await OldLinkPage({ params: Promise.resolve({ jeton: TOKEN_B }) })),
  };
}

afterEach(() => {
  // Nouveau document (T160) : les modules (donc le jeton lu) repartent à neuf.
  vi.resetModules();
  calls.read.length = 0;
});

describe("T111 QA2 — jeton gardé dans le module, jamais dans le rendu serveur", () => {
  it.each([
    ["fragment", `http://localhost/invitation#${TOKEN_A}`, undefined],
    ["ancienne forme", `http://localhost/invitation/${TOKEN_A}`, TOKEN_A],
  ])("A lu côté navigateur (%s), puis rendu serveur des deux pages pour un autre visiteur : A absent du HTML", async (_label, url, pathToken) => {
    const first = await browserVisit(url, pathToken);
    expect(calls.read).toEqual([TOKEN_A]);
    expect(first.hidden).toBe(TOKEN_A);
    expect(first.address).toBe("/invitation");

    const { plain, oldForm } = await serverHtml();
    for (const html of [plain, oldForm]) {
      expect(html).not.toContain(TOKEN_A);
      expect(html).not.toContain("Premier_visiteur");
      // Le serveur ne rend que l'attente : aucun formulaire, aucun champ jeton.
      expect(html).toContain(translate("fr", "invitation.loading"));
      expect(html).not.toContain('name="jeton"');
    }
    // Le jeton du chemin (B) n'est pas recopié dans le HTML non plus.
    expect(oldForm).not.toContain(TOKEN_B);
    // Aucun appel de lecture pendant le rendu serveur.
    expect(calls.read).toEqual([TOKEN_A]);

    // Le rendu serveur de /invitation/<B> n'a pas écrit B dans la variable :
    // le document du premier visiteur, remonté sur /invitation, relit A.
    calls.read.length = 0;
    const again = await browserVisit("http://localhost/invitation");
    expect(calls.read).toEqual([TOKEN_A]);
    expect(again.hidden).toBe(TOKEN_A);
  });

  it("sans aucun jeton lu avant : rendu serveur sans jeton, et un navigateur neuf sans jeton n'en invente pas", async () => {
    const { plain, oldForm } = await serverHtml();
    expect(plain).not.toContain(TOKEN_B);
    expect(oldForm).not.toContain(TOKEN_B);
    const visit = await browserVisit("http://localhost/invitation");
    // T160 : aucun jeton → aucun appel au serveur, message « rouvrez le lien ».
    expect(calls.read).toEqual([]);
    expect(visit.hidden).toBeUndefined();
    expect(visit.etat).toBe("sans_lien");
  });
});
