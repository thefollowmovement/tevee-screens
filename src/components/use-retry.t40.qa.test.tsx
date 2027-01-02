// @vitest-environment jsdom
// QA T40 tour 2 : « Réessayer » quand la page part pendant l'essai (la
// personne change d'adresse), et double appui dans le même instant.
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, use, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { RETRY_TIMEOUT_MS } from "./use-retry";

const t = ERROR_PAGE_TEXTS.fr;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  consoleError = vi.spyOn(console, "error");
});
afterEach(() => {
  cleanup();
  consoleError.mockRestore();
  vi.useRealTimers();
});

/** Page d'erreur dont le serveur ne répond qu'à `answer()`. */
function setup() {
  const retry = vi.fn();
  let answer = () => undefined as void;
  function Wait({ response }: { response: Promise<void> }) {
    use(response);
    return null;
  }
  function Harness() {
    const [response, setResponse] = useState<Promise<void> | null>(null);
    return (
      <>
        {response && <Wait response={response} />}
        <ErrorPage
          error={new Error("x")}
          retry={() => {
            retry();
            setResponse(new Promise<void>((resolve) => (answer = resolve)));
          }}
        />
      </>
    );
  }
  return { retry, Harness, answer: () => act(async () => answer()) };
}

it("page quittée pendant l'essai : plus aucun minuteur, réponse tardive sans effet ni avertissement", async () => {
  const { retry, Harness, answer } = setup();
  const view = render(<Harness />);
  await act(async () => screen.getByRole("button").click());
  expect(screen.getByRole("button").textContent).toBe(t.retrying);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  view.unmount();
  const before = vi.getTimerCount();
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS * 2));
  await answer();
  expect(before).toBe(0);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toBe("");
  expect(consoleError).not.toHaveBeenCalled();
});

it("essai terminé avant le délai : le minuteur est annulé, l'essai suivant a droit à ses 15 secondes entières", async () => {
  const { retry, Harness, answer } = setup();
  render(<Harness />);
  const button = screen.getByRole("button");
  await act(async () => button.click());
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS - 1_000));
  await answer();
  expect(button.textContent).toBe(t.retry);
  await act(async () => button.click());
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS - 1_000));
  expect(button.textContent).toBe(t.retrying);
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(button.textContent).toBe(t.retry);
  expect(retry).toHaveBeenCalledTimes(2);
});

it("mode strict de React : un appui = une seule demande ; le bouton garde le clavier (jamais `disabled`)", async () => {
  const { retry, Harness } = setup();
  render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  const button = screen.getByRole("button") as HTMLButtonElement;
  button.focus();
  await act(async () => button.click());
  await act(async () => button.click());
  expect(retry).toHaveBeenCalledTimes(1);
  expect(button.textContent).toBe(t.retrying);
  expect(button.disabled).toBe(false);
  expect(document.activeElement).toBe(button);
});
