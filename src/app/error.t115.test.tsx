// @vitest-environment jsdom
// T115 : focus clavier après un « Réessayer » raté, sur les deux vraies pages
// d'erreur (page de la partie en panne et page de secours de la mise en page).
// Règles détaillées de l'aide : src/components/retry-focus.t115.test.tsx.
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "@/components/retry-focus";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import ErrorPage from "./error";
import GlobalError from "./global-error";

const fr = ERROR_PAGE_TEXTS.fr;
const en = ERROR_PAGE_TEXTS.en;

beforeEach(() => {
  vi.useFakeTimers();
  // Page de secours : `<html>` dans `<div>`, avertissement attendu de React, sans effet ici.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  forgetRetryFocus();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type PageProps = { error: unknown; retry: () => void };

/** Comme Next : réponse `false` → page d'erreur neuve (autre instance) ; `true` → la page revient. */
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
  return { answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)) };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const button = (name: string) => screen.getByRole("button", { name });

it.each([false, true])("page d'erreur, essai raté au clavier (mode strict : %s) : focus sur le nouveau « Réessayer »", async (strict) => {
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const server = nextLike(ErrorPage, { strict });
  await wait(0);
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(document.body);
  const before = button(fr.retry);
  await pressKey(before);
  focus.mockClear();
  await server.answer(false);
  expect(before.isConnected).toBe(false);
  expect(document.activeElement).toBe(button(fr.retry));
  expect(focus).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toBe(`${fr.heading}${fr.text}`);
  expect(button(fr.retry).hasAttribute("disabled")).toBe(false);
});

it("page d'erreur, essai réussi : rien n'est déplacé", async () => {
  const server = nextLike(ErrorPage);
  await pressKey(button(fr.retry));
  await server.answer(true);
  await wait(0);
  expect(screen.getByText("page revenue")).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
});

it("page d'erreur, première ouverture : le focus ne bouge pas", async () => {
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
  await wait(0);
  expect(document.activeElement).toBe(field);
});

it.each([
  [0, fr.retry],
  [1, en.retry],
] as const)("page de secours : le focus revient sur le bouton qui a lancé l'essai (n° %i, « %s »)", async (index, name) => {
  const server = nextLike(GlobalError);
  await pressKey(screen.getAllByRole("button")[index]!);
  await server.answer(false);
  expect(document.activeElement).toBe(button(name));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
});

it("page de secours, appui sans focus (clic d'un navigateur qui ne donne pas le focus aux boutons) : focus sur le premier bouton", async () => {
  const server = nextLike(GlobalError);
  await act(async () => screen.getAllByRole("button")[1]!.click());
  expect(document.activeElement).toBe(document.body);
  await server.answer(false);
  expect(document.activeElement).toBe(button(fr.retry));
});

it("page de secours, première ouverture et essai réussi : rien ne bouge", async () => {
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  const server = nextLike(GlobalError, { strict: true });
  await wait(0);
  expect(focus).not.toHaveBeenCalled();
  await act(async () => button(en.retry).click());
  await server.answer(true);
  await wait(0);
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(document.body);
});
