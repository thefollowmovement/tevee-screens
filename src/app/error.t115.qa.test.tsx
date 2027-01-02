// @vitest-environment jsdom
// T115 (QA) : page de secours (global-error) en français et en anglais, avec
// et sans mode strict, rendue comme dans Next : à la racine du document.
// Attention : tous les rendus de ce fichier passent par `renderAsDocument`.
// Un rendu ordinaire (dans un `<div>`) avant le premier rendu sur le document
// empêche React d'écouter les clics sur le document (vu en QA : « Réessayer »
// ne réagissait plus), et `<html>` dans un `<div>` fausse le mode strict.
// Cas limites de l'aide elle-même : src/components/retry-focus.t115.qa.test.tsx.
import { act, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "@/components/retry-focus";
import { RETRY_TIMEOUT_MS } from "@/components/use-retry";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import ErrorPage from "./error";
import GlobalError from "./global-error";

const fr = ERROR_PAGE_TEXTS.fr;
const en = ERROR_PAGE_TEXTS.en;

const roots: Root[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  forgetRetryFocus();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderAsDocument(tree: ReactNode) {
  const root = createRoot(document as unknown as HTMLElement);
  roots.push(root);
  act(() => root.render(tree));
}

type PageProps = { error: unknown; retry: () => void };

/** Comme Next : réponse `false` → page de secours neuve (autre instance) ; `true` → la page revient. */
function nextLike(Page: ComponentType<PageProps>, { strict = false } = {}) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { attempt: number; response: Promise<boolean> | null };
  function Outcome({ attempt, response, retry }: State & { retry: () => void }) {
    const ok = response ? use(response) : false;
    return ok ? (
      <html lang="fr">
        <body>
          <p>page revenue</p>
        </body>
      </html>
    ) : (
      <Page key={attempt} error={new Error("x")} retry={retry} />
    );
  }
  function Harness() {
    const [state, setState] = useState<State>({ attempt: 0, response: null });
    const retry = () => {
      const response = new Promise<boolean>((resolve) => answers.push(resolve));
      setState((s) => ({ attempt: s.attempt + 1, response }));
    };
    return <Outcome {...state} retry={retry} />;
  }
  renderAsDocument(strict ? <StrictMode><Harness /></StrictMode> : <Harness />);
  return {
    answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)),
    requests: () => answers.length,
  };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

it.each([
  ["fr", false],
  ["en", false],
  ["fr", true],
  ["en", true],
] as const)("page de secours, bouton %s, mode strict %s : deux essais ratés, focus sur le bouton de la même langue, une fois", async (lang, strict) => {
  const texts = ERROR_PAGE_TEXTS[lang];
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const server = nextLike(GlobalError, { strict });
  await wait(0);
  expect(focus).not.toHaveBeenCalled();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = screen.getByRole("button", { name: texts.retry });
    await pressKey(before);
    expect(screen.getByRole("button", { name: texts.retrying })).toBe(before);
    focus.mockClear();
    await server.answer(false);
    await wait(0);
    expect(before.isConnected).toBe(false);
    const after = screen.getByRole("button", { name: texts.retry });
    expect(document.activeElement, `essai ${attempt}`).toBe(after);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(after.getAttribute("data-retry-focus")).toBe(lang);
    expect(after.closest("section")?.getAttribute("lang")).toBe(lang);
    expect(after.hasAttribute("disabled")).toBe(false);
    expect(after.getAttribute("aria-disabled")).toBe("false");
    expect(screen.getAllByRole("alert")).toHaveLength(2);
  }
  expect(server.requests()).toBe(2);
});

it("page de secours, réponse arrivée après la limite (bouton anglais) : rien ne bouge", async () => {
  const server = nextLike(GlobalError);
  await pressKey(screen.getByRole("button", { name: en.retry }));
  await wait(RETRY_TIMEOUT_MS + 1);
  await server.answer(false);
  expect(document.activeElement).toBe(document.body);
});

it("page de secours, essai réussi en mode strict (bouton anglais) : rien ne bouge, aucun minuteur restant", async () => {
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const server = nextLike(GlobalError, { strict: true });
  await pressKey(screen.getByRole("button", { name: en.retry }));
  focus.mockClear();
  await server.answer(true);
  await wait(0);
  expect(screen.getByText("page revenue")).toBeTruthy();
  expect(focus).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("page de la partie remplacée par la page de secours (la panne gagne la mise en page) : focus sur le premier bouton, en français", async () => {
  const answers: ((ok: boolean) => void)[] = [];
  function Outcome({ response, retry }: { response: Promise<boolean> | null; retry: () => void }) {
    const ok = response ? use(response) : true;
    return ok ? (
      <html lang="en">
        <body>
          <ErrorPage error={new Error("x")} retry={retry} />
        </body>
      </html>
    ) : (
      <GlobalError error={new Error("x")} retry={retry} />
    );
  }
  function Harness() {
    const [response, setResponse] = useState<Promise<boolean> | null>(null);
    const retry = () => setResponse(new Promise<boolean>((resolve) => answers.push(resolve)));
    return <Outcome response={response} retry={retry} />;
  }
  renderAsDocument(<Harness />);
  const before = screen.getByRole("button");
  expect(before.getAttribute("data-retry-focus")).toBe("retry");
  await pressKey(before);
  await act(async () => answers.at(-1)!(false));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: fr.retry }));
});

it("page de secours : aucun stockage du navigateur après plusieurs essais", async () => {
  const server = nextLike(GlobalError);
  await pressKey(screen.getByRole("button", { name: en.retry }));
  await server.answer(false);
  await pressKey(screen.getByRole("button", { name: fr.retry }));
  await server.answer(false);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
  expect(document.cookie).toBe("");
});
