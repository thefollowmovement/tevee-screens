// @vitest-environment jsdom
// T214 (QA) : cas limites de `rememberRetryFocus` appelé sans `document`.
// Appel sans document puis nouvel appui normal, deux appels sans document de
// suite, `forgetRetryFocus` ensuite, essai retenu puis appel sans document et
// page d'erreur neuve à la même adresse avant 15 s (aussi avec la vraie page
// d'erreur), rien de créé par l'appel sans document (même quand un essai
// précédent a laissé son état), `document` toujours remis.
// Tests du développeur : src/components/retry-focus.t214.test.ts.
import { act, cleanup, render, screen } from "@testing-library/react";
import { use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { forgetRetryFocus, rememberRetryFocus, RETRY_FOCUS_ATTRIBUTE, useRetryFocus } from "./retry-focus";
import { RETRY_TIMEOUT_MS } from "./use-retry";

const fr = ERROR_PAGE_TEXTS.fr;
const MAX_AGE_MS = 15_000;
const realDocument = document;

beforeEach(() => {
  vi.useFakeTimers();
  history.replaceState(null, "", "/ecrans");
});
afterEach(() => {
  // Remis même si un test a échoué pendant que `document` était retiré.
  vi.unstubAllGlobals();
  expect(globalThis.document).toBe(realDocument);
  cleanup();
  forgetRetryFocus();
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Page d'erreur neuve : boutons « Réessayer » (valeurs d'attribut données) et focus après un essai raté. */
function NewErrorPage({ names = ["retry"] }: { names?: string[] }) {
  useRetryFocus();
  return (
    <div>
      {names.map((name) => (
        <button key={name} type="button" {...{ [RETRY_FOCUS_ATTRIBUTE]: name }}>
          {`Réessayer ${name}`}
        </button>
      ))}
    </div>
  );
}

/** Appui sur un bouton « Réessayer » d'une ancienne page, qui disparaît ensuite (le focus retombe sur `<body>`). */
function pressOnOldPage(name = "retry") {
  const old = document.createElement("button");
  old.setAttribute(RETRY_FOCUS_ATTRIBUTE, name);
  document.body.append(old);
  old.focus();
  rememberRetryFocus(MAX_AGE_MS);
  old.remove();
  expect(document.activeElement).toBe(document.body);
}

/** `document` retiré le temps de `during`, puis remis, même si `during` lève une erreur. */
function withoutDocument(during: () => void) {
  vi.stubGlobal("document", undefined);
  try {
    expect(typeof document).toBe("undefined");
    during();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(globalThis.document).toBe(realDocument);
}

const callWithoutDocument = () => withoutDocument(() => rememberRetryFocus(MAX_AGE_MS));

describe("T214 (QA) : appel sans document, puis suite normale", () => {
  it("témoin avec horloge simulée : appui, 14,5 s plus tard, page d'erreur neuve à la même adresse → focus", () => {
    pressOnOldPage();
    vi.advanceTimersByTime(14_500);
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Réessayer retry" }));
  });

  it("essai retenu, appel sans document à 14 s, page d'erreur neuve à la même adresse à 14,5 s → pas de focus", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    pressOnOldPage();
    focus.mockClear();
    vi.advanceTimersByTime(14_000);
    callWithoutDocument();
    vi.advanceTimersByTime(500);
    expect(location.pathname).toBe("/ecrans");
    render(<NewErrorPage />);
    screen.getByRole("button", { name: "Réessayer retry" });
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });

  it("appel sans document puis nouvel appui avec document : le nouvel essai marche normalement (bon bouton parmi deux)", () => {
    pressOnOldPage("fr");
    callWithoutDocument();
    pressOnOldPage("en");
    render(<NewErrorPage names={["fr", "en"]} />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Réessayer en" }));
  });

  it("appel sans document sans rien de retenu, puis appui avec document : le nouvel essai marche normalement", () => {
    callWithoutDocument();
    pressOnOldPage();
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Réessayer retry" }));
  });

  it("deux appels sans document de suite après un essai retenu : aucune exception, pas de focus, puis un appui refonctionne", async () => {
    pressOnOldPage();
    expect(() => {
      callWithoutDocument();
      callWithoutDocument();
    }).not.toThrow();
    const first = render(<NewErrorPage />);
    expect(document.activeElement).toBe(document.body);
    first.unmount();
    await Promise.resolve(); // oubli en microtâche du démontage, avant le nouvel appui
    pressOnOldPage();
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Réessayer retry" }));
  });

  it("forgetRetryFocus après l'appel sans document : aucune exception, pas de focus", () => {
    pressOnOldPage();
    callWithoutDocument();
    expect(() => forgetRetryFocus()).not.toThrow();
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(document.body);
  });

  it("l'appel sans document ne crée rien : ni la page neuve, ni une suivante ne prennent le focus", () => {
    // Rend probante la 2e moitié du 3e test du développeur : ici on vérifie
    // aussi une 2e page neuve, et l'appel sans document suit une page déjà
    // montée puis démontée (état laissé par un essai précédent).
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const previous = render(<NewErrorPage />);
    previous.unmount();
    callWithoutDocument();
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(document.body);
    cleanup();
    render(<NewErrorPage />);
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });

  it("document remis même si l'appel sans document lève une erreur", () => {
    expect(() =>
      withoutDocument(() => {
        throw new Error("panne simulée");
      }),
    ).toThrow("panne simulée");
    expect(globalThis.document).toBe(realDocument);
    expect(typeof document.createElement).toBe("function");
  });
});

type PageProps = { error: unknown; retry: () => void };

/** Comme Next : réponse `false` → page d'erreur neuve (autre instance) ; `true` → la page revient. */
function nextLike(Page: ComponentType<PageProps>) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { attempt: number; response: Promise<boolean> | null };
  function Outcome({ attempt, response, retry }: State & { retry: () => void }) {
    const ok = response ? use(response) : false;
    return ok ? <p>page revenue</p> : <Page key={attempt} error={new Error("x")} retry={retry} />;
  }
  function Harness() {
    const [state, setState] = useState<State>({ attempt: 0, response: null });
    const retry = () => {
      const response = new Promise<boolean>((resolve) => answers.push(resolve));
      setState((s) => ({ attempt: s.attempt + 1, response }));
    };
    return <Outcome {...state} retry={retry} />;
  }
  render(<Harness />);
  return { answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)) };
}

const retryButton = () => screen.getByRole("button", { name: new RegExp(`^(${fr.retry}|${fr.retrying})$`) });

describe("T214 (QA) : vraie page d'erreur", () => {
  it("témoin : appui au clavier, essai raté → le focus revient sur « Réessayer »", async () => {
    const server = nextLike(ErrorPage);
    const before = retryButton();
    before.focus();
    await act(async () => before.click());
    await server.answer(false);
    expect(before.isConnected).toBe(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("appui au clavier, appel sans document pendant l'essai, essai raté avant 15 s → le focus reste au début de la page", async () => {
    expect(RETRY_TIMEOUT_MS).toBeLessThanOrEqual(MAX_AGE_MS);
    const server = nextLike(ErrorPage);
    const before = retryButton();
    before.focus();
    await act(async () => before.click());
    callWithoutDocument();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await server.answer(false);
    expect(before.isConnected).toBe(false);
    expect(retryButton().textContent).toBe(fr.retry);
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });
});
