// @vitest-environment jsdom
// QA T46 : « Réessayer » après un essai perdu, sur la vraie page d'erreur.
// Réponse tardive, double appui, page quittée pendant le nouvel essai,
// plusieurs pannes de suite.
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, use, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { RETRY_TIMEOUT_MS } from "./use-retry";

const t = ERROR_PAGE_TEXTS.fr;
let consoleError: ReturnType<typeof vi.spyOn>;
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
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  virtualConsole.off("jsdomError", onJsdomError);
  consoleError.mockRestore();
  vi.useRealTimers();
});

/** Page d'erreur ; le serveur répond à la demande n° i avec `answer(i)`. */
function setup(strict = false) {
  const answers: (() => void)[] = [];
  function Wait({ response }: { response: Promise<void> }) {
    use(response);
    return null;
  }
  function Harness() {
    const [response, setResponse] = useState<Promise<void> | null>(null);
    return (
      <>
        {response && <Wait response={response} />}
        <ErrorPage error={new Error("x")} retry={() => setResponse(new Promise<void>((resolve) => answers.push(resolve)))} />
      </>
    );
  }
  const view = render(strict ? <StrictMode><Harness /></StrictMode> : <Harness />);
  const button = screen.getByRole("button") as HTMLButtonElement;
  return {
    view,
    button,
    requests: () => answers.length,
    press: () => act(async () => button.click()),
    wait: (ms: number) => act(async () => vi.advanceTimersByTime(ms)),
    answer: (i: number) => act(async () => answers[i]!()),
    label: () => `${button.textContent} / ${button.getAttribute("aria-disabled")}`,
  };
}
const TRYING = `${t.retrying} / true`;
const READY = `${t.retry} / false`;

it.each([false, true])("trois pannes de suite (perdu, réponse tardive, nouvel appui) : chaque essai repart de zéro (mode strict : %s)", async (strict) => {
  const p = setup(strict);
  for (let i = 0; i < 3; i++) {
    await p.press();
    expect(p.requests()).toBe(i + 1);
    expect(p.label()).toBe(TRYING);
    await p.wait(RETRY_TIMEOUT_MS - 1);
    expect(p.label()).toBe(TRYING);
    await p.wait(1);
    expect(p.label()).toBe(READY);
    await p.wait(60_000);
    await p.answer(i);
    expect(p.label()).toBe(READY);
  }
  expect(consoleError).not.toHaveBeenCalled();
});

it("après une réponse tardive, double appui (séparé ou dans le même instant) : une seule demande, pas de rechargement", async () => {
  const p = setup();
  await p.press();
  await p.wait(RETRY_TIMEOUT_MS);
  await p.answer(0);
  await act(async () => {
    p.button.click();
    await Promise.resolve();
    p.button.click();
  });
  await p.press();
  expect(p.requests()).toBe(2);
  expect(p.label()).toBe(TRYING);
  expect(reloads).toBe(0);
  expect(consoleError).not.toHaveBeenCalled();
});

it("réponse rapide au deuxième essai : bouton prêt, et l'ancien délai ne le perturbe plus", async () => {
  const p = setup();
  await p.press();
  await p.wait(RETRY_TIMEOUT_MS);
  await p.answer(0);
  await p.press();
  await p.wait(5_000);
  await p.answer(1);
  expect(p.label()).toBe(READY);
  expect(vi.getTimerCount()).toBe(0);
  await p.press();
  expect(p.requests()).toBe(3);
  expect(p.label()).toBe(TRYING);
});

it("essai encore sans réponse après 15 s : un nouvel appui recharge la page, sans empiler une demande ni repasser « en cours »", async () => {
  const p = setup();
  await p.press();
  await p.wait(RETRY_TIMEOUT_MS);
  await p.press();
  expect(p.requests()).toBe(1);
  expect(p.label()).toBe(READY);
  expect(reloads).toBe(1);
});

it("page quittée pendant l'essai qui suit une réponse tardive : aucun minuteur restant, aucun avertissement", async () => {
  const p = setup();
  await p.press();
  await p.wait(RETRY_TIMEOUT_MS);
  await p.answer(0);
  await p.press();
  p.view.unmount();
  expect(vi.getTimerCount()).toBe(0);
  await p.wait(RETRY_TIMEOUT_MS * 2);
  await p.answer(1);
  expect(consoleError).not.toHaveBeenCalled();
});
