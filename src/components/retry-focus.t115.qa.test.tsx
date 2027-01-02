// @vitest-environment jsdom
// T115 (QA) : cas limites du focus après un « Réessayer » raté.
// Drapeau resté armé puis autre page d'erreur ouverte par navigation, essais
// ratés d'affilée, appui puis sortie sans remplacement, minuteurs restants,
// horloge qui saute, mode strict. Page de secours : src/app/error.t115.qa.test.tsx.
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { forgetRetryFocus, rememberRetryFocus } from "./retry-focus";
import { RETRY_TIMEOUT_MS, useRetry } from "./use-retry";

const fr = ERROR_PAGE_TEXTS.fr;

beforeEach(() => {
  vi.useFakeTimers();
  // Page de secours : `<html>` dans `<div>`, avertissement attendu de React, sans effet ici.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  forgetRetryFocus();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type PageProps = { error: unknown; retry: () => void };

/**
 * Comme Next : `retry` redemande la page dans une transition ; réponse
 * `false` → page d'erreur neuve, `true` → la page revient. Rien autour : la
 * page d'erreur (src/app/error.tsx) remplace tout ce qui est sous la mise en
 * page racine, menu compris, et la mise en page racine n'a rien de focalisable.
 * `navigate(route)` : navigation sans appui sur « Réessayer » (retour du
 * navigateur) vers une autre page, elle aussi en panne : Next démonte l'ancienne
 * page d'erreur et monte une neuve dans le même rendu.
 */
function nextLike(Page: ComponentType<PageProps>, { strict = false } = {}) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { route: string; attempt: number; response: Promise<boolean> | null };
  let go: (route: string) => void = () => undefined;
  function Outcome({ route, attempt, response, retry }: State & { retry: () => void }) {
    const ok = response ? use(response) : false;
    return ok ? <p>page revenue</p> : <Page key={`${route}-${attempt}`} error={new Error("x")} retry={retry} />;
  }
  function Harness() {
    const [state, setState] = useState<State>({ route: "ecrans", attempt: 0, response: null });
    const retry = () => {
      const response = new Promise<boolean>((resolve) => answers.push(resolve));
      setState((s) => ({ ...s, attempt: s.attempt + 1, response }));
    };
    go = (route) => setState({ route, attempt: 0, response: null });
    return <Outcome {...state} retry={retry} />;
  }
  const view = render(strict ? <StrictMode><Harness /></StrictMode> : <Harness />);
  return {
    answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)),
    requests: () => answers.length,
    navigate: (route: string) => act(async () => go(route)),
    unmount: () => view.unmount(),
  };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const retryButton = () => screen.getByRole("button", { name: new RegExp(`^(${fr.retry}|${fr.retrying})$`) });
function outsideField() {
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  return field;
}

describe("drapeau resté armé puis autre page d'erreur ouverte sans appui", () => {
  // T164 : navigation simulée sans changement d'adresse (`location` reste la
  // même) ; avec une vraie adresse différente, voir le cas suivant.
  it("navigation pendant l'essai vers une autre page en panne, à la même adresse : le focus, qui était sur l'ancien bouton, va sur le nouveau, une fois", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const server = nextLike(ErrorPage);
    const before = retryButton();
    await pressKey(before);
    focus.mockClear();
    await server.navigate("campagnes");
    await wait(0);
    expect(before.isConnected).toBe(false);
    expect(retryButton().textContent).toBe(fr.retry);
    expect(document.activeElement).toBe(retryButton());
    expect(focus).toHaveBeenCalledTimes(1);
    // Le drapeau a servi : la réponse tardive de l'ancien essai ne change rien.
    focus.mockClear();
    await server.navigate("planning");
    await wait(0);
    expect(focus).not.toHaveBeenCalled();
  });

  it("T164 : retour du navigateur pendant l'essai vers une autre page en panne, à une autre adresse : rien ne bouge, et l'essai retenu est oublié", async () => {
    history.replaceState(null, "", "/ecrans");
    try {
      const server = nextLike(ErrorPage);
      const before = retryButton();
      await pressKey(before);
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      history.pushState(null, "", "/campagnes");
      await server.navigate("campagnes");
      await wait(0);
      expect(before.isConnected).toBe(false);
      expect(retryButton().textContent).toBe(fr.retry);
      expect(document.activeElement).toBe(document.body);
      expect(focus).not.toHaveBeenCalled();
      // Retour à l'adresse de l'appui, autre page en panne : l'essai a été oublié.
      history.pushState(null, "", "/ecrans");
      await server.navigate("ecrans");
      await wait(0);
      expect(focus).not.toHaveBeenCalled();
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("navigation après la sortie de la page d'erreur (page sans erreur entre les deux) : rien ne bouge", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await server.answer(true);
    await wait(0);
    expect(screen.getByText("page revenue")).toBeTruthy();
    const field = outsideField();
    await server.navigate("campagnes");
    await wait(0);
    expect(screen.getByRole("button", { name: fr.retry })).toBeTruthy();
    expect(document.activeElement).toBe(field);
  });

  it("appui puis sortie sans remplacement (page démontée) : une page d'erreur ouverte 1 s après ne prend pas le focus", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    server.unmount();
    await wait(1000);
    const field = outsideField();
    render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
    await wait(0);
    expect(document.activeElement).toBe(field);
  });

  it("drapeau lu par une page qui n'a aucun bouton marqué : rien n'est focalisé et il est effacé quand même", async () => {
    rememberRetryFocus(RETRY_TIMEOUT_MS);
    function Unmarked() {
      const { tryAgain } = useRetry(() => undefined);
      return (
        <button type="button" onClick={tryAgain}>
          autre
        </button>
      );
    }
    const field = outsideField();
    const view = render(<Unmarked />);
    await wait(0);
    expect(document.activeElement).toBe(field);
    view.unmount();
    render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
    await wait(0);
    expect(document.activeElement).toBe(field);
  });
});

describe("essais ratés d'affilée", () => {
  it("trois essais ratés de suite : le focus revient à chaque fois, une seule demande par appui", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const server = nextLike(ErrorPage);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = retryButton();
      await pressKey(before);
      focus.mockClear();
      await server.answer(false);
      expect(before.isConnected).toBe(false);
      expect(document.activeElement, `essai ${attempt}`).toBe(retryButton());
      expect(focus).toHaveBeenCalledTimes(1);
      expect(retryButton().hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("alert").textContent).toBe(`${fr.heading}${fr.text}`);
    }
    expect(server.requests()).toBe(3);
  });

  it("second remplacement sans nouvel appui (focus déplacé ailleurs entre-temps) : rien ne bouge", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
    const field = outsideField();
    await server.navigate("ecrans");
    await wait(0);
    expect(document.activeElement).toBe(field);
  });

  it("double appui rapide (Entrée deux fois) : une seule demande, focus remis une fois", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const server = nextLike(ErrorPage);
    const before = retryButton();
    await pressKey(before);
    await act(async () => before.click());
    expect(server.requests()).toBe(1);
    focus.mockClear();
    await server.answer(false);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(retryButton());
  });
});

describe("minuteurs et horloge", () => {
  it("aucun minuteur ne reste après la sortie, ni après un remplacement, ni après un succès", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await server.answer(false);
    await wait(0);
    expect(vi.getTimerCount()).toBe(0);
    await pressKey(retryButton());
    await server.answer(true);
    await wait(0);
    expect(vi.getTimerCount()).toBe(0);
    server.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("appui puis démontage pendant l'essai : aucun minuteur restant, et le drapeau est oublié sans attendre de minuteur", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    server.unmount();
    // Sans faire avancer l'horloge (seules les microtâches passent) : l'oubli ne doit pas dépendre d'un minuteur.
    await act(async () => undefined);
    const field = outsideField();
    render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
    expect(document.activeElement).toBe(field);
    await wait(0);
    expect(document.activeElement).toBe(field);
    cleanup();
    await wait(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("horloge qui saute (veille de l'ordinateur) au-delà de la limite sans que les minuteurs tournent : rien ne bouge", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() + RETRY_TIMEOUT_MS + 1);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("horloge pile à la limite : le focus revient encore", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() + RETRY_TIMEOUT_MS);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("réponse très tardive (une minute) : rien ne bouge, et le drapeau ne ressert pas ensuite", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await wait(60_000);
    await server.answer(false);
    expect(document.activeElement).toBe(document.body);
    cleanup();
    const field = outsideField();
    render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
    await wait(0);
    expect(document.activeElement).toBe(field);
  });
});

describe("mode strict", () => {
  it("ouverture, navigation et essai raté : un seul focus, jamais à l'ouverture", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const server = nextLike(ErrorPage, { strict: true });
    await wait(0);
    expect(focus).not.toHaveBeenCalled();
    await server.navigate("campagnes");
    await wait(0);
    expect(focus).not.toHaveBeenCalled();
    await pressKey(retryButton());
    focus.mockClear();
    await server.answer(false);
    await wait(0);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(retryButton());
    // Le drapeau a servi : un nouveau rendu en mode strict ne le relit pas.
    cleanup();
    const field = outsideField();
    render(
      <StrictMode>
        <ErrorPage error={new Error("x")} retry={() => undefined} />
      </StrictMode>,
    );
    await wait(0);
    expect(document.activeElement).toBe(field);
  });
});
