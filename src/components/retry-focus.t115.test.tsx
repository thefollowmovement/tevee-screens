// @vitest-environment jsdom
// T115 : après un « Réessayer » raté, la page d'erreur neuve remet le focus sur
// son bouton. Rien ne bouge à la première ouverture, après un essai réussi,
// après un essai perdu (vrai rechargement) ou si la réponse arrive trop tard.
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "./retry-focus";
import { RETRY_TIMEOUT_MS, useRetry } from "./use-retry";

/** Rechargements demandés : jsdom ne sait pas recharger et le signale ici (`location.reload` ne peut pas être remplacé). */
let reloads = 0;
const { virtualConsole } = (globalThis as unknown as {
  jsdom: { virtualConsole: { on(e: string, f: (e: Error) => void): void; off(e: string, f: (e: Error) => void): void } };
}).jsdom;
const onJsdomError = (error: Error) => {
  if (/not implemented.*navigation/i.test(error.message)) reloads++;
};
beforeEach(() => {
  reloads = 0;
  virtualConsole.on("jsdomError", onJsdomError);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  forgetRetryFocus();
  virtualConsole.off("jsdomError", onJsdomError);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type PageProps = { error: unknown; retry: () => void };

/** Page d'erreur réduite : message annoncé, bouton marqué, lien. */
function SmallErrorPage({ retry }: PageProps) {
  const { trying, tryAgain } = useRetry(retry);
  return (
    <main>
      <div role="alert">panne</div>
      <button type="button" data-retry-focus="retry" onClick={tryAgain} aria-disabled={trying}>
        {trying ? "en cours" : "Réessayer"}
      </button>
      <a href="#accueil">accueil</a>
    </main>
  );
}

/**
 * Comme Next : `retry` redemande la page (état changé dans la transition, la
 * réponse est attendue avec `use`). Réponse `false` (panne qui dure) : page
 * d'erreur NEUVE (autre instance, l'ancienne disparaît avec son bouton).
 * Réponse `true` : la page revient.
 */
function nextLike(Page: ComponentType<PageProps>, { strict = false } = {}) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { attempt: number; response: Promise<boolean> | null };
  function Outcome({ attempt, response, retry }: State & { retry: () => void }) {
    const ok = response ? use(response) : false;
    return ok ? <p>page revenue</p> : <Page key={attempt} error={new Error("x")} retry={retry} />;
  }
  function Harness() {
    const [state, setState] = useState<State>({ attempt: 0, response: null });
    // Promesse créée hors de la mise à jour : React peut rejouer celle-ci, la réponse doit rester la même.
    const retry = () => {
      const response = new Promise<boolean>((resolve) => answers.push(resolve));
      setState((s) => ({ attempt: s.attempt + 1, response }));
    };
    return <Outcome {...state} retry={retry} />;
  }
  render(strict ? <StrictMode><Harness /></StrictMode> : <Harness />);
  return {
    answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)),
    requests: () => answers.length,
  };
}

/** Appui au clavier : le bouton a le focus, puis Entrée (un clic dans jsdom). */
const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const retryButton = () => screen.getByRole("button");

/** Champ hors de la page d'erreur : sert à voir si le focus a bougé. */
function outsideField() {
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  return field;
}

it("essai raté lancé au clavier : la page neuve remet le focus sur son bouton, à chaque essai", async () => {
  const server = nextLike(SmallErrorPage);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = retryButton();
    await pressKey(before);
    expect(retryButton().textContent).toBe("en cours");
    await server.answer(false);
    const after = retryButton();
    expect(before.isConnected, `essai ${attempt}`).toBe(false);
    expect(after).not.toBe(before);
    expect(document.activeElement).toBe(after);
    expect(after.textContent).toBe("Réessayer");
    expect(after.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("panne");
  }
  expect(server.requests()).toBe(2);
});

it("réponse juste avant la limite : focus remis ; juste après (essai déjà « perdu ») : rien ne bouge", async () => {
  const server = nextLike(SmallErrorPage);
  await pressKey(retryButton());
  await wait(RETRY_TIMEOUT_MS - 1);
  await server.answer(false);
  expect(document.activeElement).toBe(retryButton());

  await pressKey(retryButton());
  await wait(RETRY_TIMEOUT_MS + 1);
  await server.answer(false);
  expect(retryButton().textContent).toBe("Réessayer");
  expect(document.activeElement).toBe(document.body);
});

it("première ouverture d'une page d'erreur (navigation, rechargement) : le focus ne bouge pas", async () => {
  const field = outsideField();
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
  await wait(0);
  expect(document.activeElement).toBe(field);
  expect(focus).not.toHaveBeenCalled();
});

it("le drapeau est effacé dès qu'il a servi : une autre page d'erreur ouverte ensuite ne prend pas le focus", async () => {
  const server = nextLike(SmallErrorPage);
  await pressKey(retryButton());
  await server.answer(false);
  expect(document.activeElement).toBe(retryButton());
  const field = outsideField();
  render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
  await wait(0);
  expect(document.activeElement).toBe(field);
});

it("essai réussi : rien n'est déplacé dans la page revenue, ni dans une page d'erreur ouverte juste après", async () => {
  const server = nextLike(SmallErrorPage);
  await pressKey(retryButton());
  await server.answer(true);
  expect(screen.getByText("page revenue")).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
  await wait(0);
  const field = outsideField();
  render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
  await wait(0);
  expect(document.activeElement).toBe(field);
});

it("essai perdu puis vrai rechargement : la page rechargée ne prend pas le focus", async () => {
  const server = nextLike(SmallErrorPage);
  await pressKey(retryButton());
  await wait(RETRY_TIMEOUT_MS);
  await pressKey(retryButton());
  expect(reloads).toBe(1);
  expect(server.requests()).toBe(1);
  // jsdom ne recharge pas : la page rechargée est jouée par un nouveau rendu (la mémoire du module, elle, resterait).
  cleanup();
  const field = outsideField();
  render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
  await wait(0);
  expect(document.activeElement).toBe(field);
});

it("mode strict de React : un seul déplacement du focus après l'essai raté, aucun à l'ouverture", async () => {
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const server = nextLike(SmallErrorPage, { strict: true });
  await wait(0);
  expect(focus).not.toHaveBeenCalled();
  await pressKey(retryButton());
  focus.mockClear();
  await server.answer(false);
  await wait(0);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(retryButton());
  expect(server.requests()).toBe(1);
});

it("aucun stockage du navigateur : ni localStorage ni sessionStorage", async () => {
  const server = nextLike(SmallErrorPage);
  await pressKey(retryButton());
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
  await server.answer(false);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});
