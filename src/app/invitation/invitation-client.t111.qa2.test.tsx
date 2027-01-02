// @vitest-environment jsdom
// T111 QA tour 2 — enchaînements dans le même document (jeton gardé dans le
// module) : ancienne forme puis fragment, fragment puis ancienne forme,
// remontage sur `/invitation` sans rien, fragments vides ou illisibles après
// un premier lien, changement de jeton sans démontage, mode strict ;
// `history.replaceState` absent ou qui lève ; rendu serveur (même processus)
// après une lecture : jamais le jeton lu dans le HTML, ni lu ni écrit.
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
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
/** Nouveau document (T160) : module du lien relu à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}
beforeEach(newDocument);
const A = "Lien_A-premier".padEnd(43, "a");
const B = "Lien_B-second".padEnd(43, "b");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const originalReplaceState = window.history.replaceState;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const page = (pathToken?: string) => <InvitationClient locale="fr" localeChosen={false} minLength={12} {...(pathToken ? { pathToken } : {})} />;

/** Ouvre une adresse dans le même document (la page précédente est démontée). */
async function open(address: string, opts: { pathToken?: string; strict?: boolean } = {}) {
  cleanup();
  calls.read.length = 0;
  originalReplaceState.call(window.history, null, "", address);
  const view = render(opts.strict ? <StrictMode>{page(opts.pathToken)}</StrictMode> : page(opts.pathToken));
  await settle();
  return view;
}
const hidden = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
/** Jeton relu sur `/invitation` nu (remontage après un rafraîchissement). */
async function remountedToken() {
  await open("/invitation");
  return calls.read;
}

afterEach(() => {
  cleanup();
  window.history.replaceState = originalReplaceState;
  calls.read.length = 0;
  calls.result = VALID;
});

describe("T111 QA2 — enchaînements de liens dans le même document", () => {
  it.each([false, true])("ancienne forme A puis fragment B → B (puis remontage → B) ; strict %s", async (strict) => {
    await open(`/invitation/${A}`, { pathToken: A, strict });
    expect(hidden()).toBe(A);
    await open(`/invitation#${B}`, { strict });
    expect(calls.read.every((t) => t === B)).toBe(true);
    expect(calls.read.length).toBeGreaterThan(0);
    expect(hidden()).toBe(B);
    expect(address()).toBe("/invitation");
    expect(await remountedToken()).toEqual([B]);
  });

  it.each([false, true])("fragment A puis ancienne forme B → B (puis remontage → B) ; strict %s", async (strict) => {
    await open(`/invitation#${A}`, { strict });
    expect(hidden()).toBe(A);
    await open(`/invitation/${B}`, { pathToken: B, strict });
    expect(calls.read.every((t) => t === B)).toBe(true);
    expect(hidden()).toBe(B);
    expect(address()).toBe("/invitation");
    expect(await remountedToken()).toEqual([B]);
  });

  it("ancienne forme B avec un fragment A en plus : le chemin passe avant le fragment", async () => {
    await open(`/invitation/${B}#${A}`, { pathToken: B });
    expect(calls.read).toEqual([B]);
    expect(address()).toBe("/invitation");
    expect(await remountedToken()).toEqual([B]);
  });

  it.each([false, true])("A puis /invitation sans rien, plusieurs fois → toujours A ; strict %s", async (strict) => {
    await open(`/invitation#${A}`);
    for (let i = 0; i < 3; i++) {
      await open("/invitation", { strict });
      expect(calls.read.length).toBeGreaterThan(0);
      expect(calls.read.every((t) => t === A)).toBe(true);
      expect(hidden()).toBe(A);
    }
  });

  it.each(["#", "#?", "#&", "#?utm_source=mail", "#&a=1", "#%", "#%E0%A4%A", "?utm=1", "?utm=1#"])(
    "A puis /invitation%s (fragment vide ou illisible) → A conservé",
    async (suffix) => {
      await open(`/invitation/${A}`, { pathToken: A });
      await open(`/invitation${suffix}`);
      expect(calls.read).toEqual([A]);
      expect(hidden()).toBe(A);
      expect(address()).toBe("/invitation");
      expect(await remountedToken()).toEqual([A]);
    },
  );

  // T160 : règle changée — un fragment fait seulement de blancs compte comme
  // vide (avant : les blancs étaient pris pour un jeton, donc « lien inconnu »).
  it.each(["#%20%20", "#%09"])("A puis un fragment de blancs (%s) : A conservé, jamais les blancs ni un envoi vide", async (hash) => {
    await open(`/invitation#${A}`);
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([A]);
    expect(calls.read).not.toContain("");
    expect(hidden()).toBe(A);
    expect(document.body.textContent).not.toContain(translate("fr", "invitation.unknown.title"));
    expect(address()).toBe("/invitation");
  });

  it("A puis un lien B inconnu : B est lu (pas A), la page dit « lien inconnu »", async () => {
    await open(`/invitation#${A}`);
    calls.result = { state: "inconnue" };
    await open(`/invitation#${B}`);
    expect(calls.read).toEqual([B]);
    expect(document.body.textContent).toContain(translate("fr", "invitation.unknown.title"));
    expect(hidden()).toBeUndefined();
  });

  it("même composant, pathToken qui passe de A à B sans démontage → B ; puis sans pathToken → B", async () => {
    cleanup();
    originalReplaceState.call(window.history, null, "", `/invitation/${A}`);
    const view = render(page(A));
    await settle();
    expect(hidden()).toBe(A);
    calls.read.length = 0;
    originalReplaceState.call(window.history, null, "", `/invitation/${B}`);
    view.rerender(page(B));
    await settle();
    expect(calls.read).toEqual([B]);
    expect(hidden()).toBe(B);
    calls.read.length = 0;
    view.rerender(page());
    await settle();
    expect(calls.read).toEqual([B]);
    expect(hidden()).toBe(B);
  });

  it("nouveau document (oubli) après A : /invitation nu ne relit pas A", async () => {
    await open(`/invitation#${A}`);
    await newDocument();
    calls.result = { state: "inconnue" };
    // T160 : aucun jeton → aucun appel au serveur, message « rouvrez le lien ».
    expect(await remountedToken()).toEqual([]);
    expect(document.querySelector('[data-etat="sans_lien"]')).not.toBeNull();
  });
});

describe("T111 QA2 — history.replaceState absent ou refusé", () => {
  it.each([
    [
      "lève une SecurityError",
      () => {
        throw new DOMException("refusé", "SecurityError");
      },
    ],
    ["absent (undefined)", undefined],
    ["n'est pas une fonction", 42],
  ])("replaceState %s : le lien est lu quand même, le formulaire porte le jeton, puis remontage → même jeton", async (_label, value) => {
    for (const [url, pathToken] of [
      [`/invitation#${A}`, undefined],
      [`/invitation/${B}`, B],
    ] as const) {
      await newDocument();
      cleanup();
      calls.read.length = 0;
      originalReplaceState.call(window.history, null, "", url);
      (window.history as unknown as { replaceState: unknown }).replaceState = value;
      expect(() => render(page(pathToken))).not.toThrow();
      await settle();
      const expected = pathToken ?? A;
      expect(calls.read).toEqual([expected]);
      expect(hidden()).toBe(expected);
      expect(document.querySelector('[data-etat="valide"]')).not.toBeNull();
      window.history.replaceState = originalReplaceState;
      expect(await remountedToken()).toEqual([expected]);
    }
  });

  it("replaceState qui lève en mode strict : jeton lu les deux fois, jamais vide", async () => {
    originalReplaceState.call(window.history, null, "", `/invitation#${A}`);
    window.history.replaceState = () => {
      throw new Error("refusé");
    };
    render(<StrictMode>{page()}</StrictMode>);
    await settle();
    expect(calls.read.length).toBeGreaterThan(0);
    expect(calls.read.every((t) => t === A)).toBe(true);
    expect(hidden()).toBe(A);
  });
});

describe("T111 QA2 — rendu serveur dans le même processus après une lecture", () => {
  it.each([
    ["fragment", `/invitation#${A}`, undefined],
    ["ancienne forme", `/invitation/${A}`, A],
  ])("A lu (%s), puis rendu serveur de toutes les formes : A jamais dans le HTML, variable ni lue ni écrite", async (_l, url, pathToken) => {
    await open(url, pathToken ? { pathToken } : {});
    expect(hidden()).toBe(A);
    cleanup();
    calls.read.length = 0;
    for (const props of [{}, { pathToken: B }, { pathToken: "" }, { pathToken: A }]) {
      for (const locale of ["fr", "en"] as const) {
        const html = renderToStaticMarkup(<InvitationClient locale={locale} localeChosen={false} minLength={12} {...props} />);
        expect(html).not.toContain(A);
        expect(html).not.toContain(B);
        expect(html).not.toContain('name="jeton"');
        expect(html).toContain(translate(locale, "invitation.loading"));
      }
    }
    // Aucune lecture pendant le rendu serveur.
    expect(calls.read).toEqual([]);
    // Le rendu serveur avec pathToken B n'a rien écrit : le document relit A.
    expect(await remountedToken()).toEqual([A]);
  });
});
