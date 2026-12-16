// @vitest-environment jsdom
// T46 : essai perdu (plus de 15 s) auquel le serveur répond quand même, puis
// nouvel essai sur la même page : il repart de zéro (« en cours », puis ses 15 s).
import { act, cleanup, render, screen } from "@testing-library/react";
import { use, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RETRY_TIMEOUT_MS, useRetry } from "./use-retry";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("réponse tardive après un essai perdu : l'essai suivant s'affiche « en cours » et a ses 15 secondes", async () => {
  const retry = vi.fn();
  let answer = () => undefined as void;
  function Wait({ response }: { response: Promise<void> }) {
    use(response);
    return null;
  }
  function Harness() {
    const [response, setResponse] = useState<Promise<void> | null>(null);
    const { trying, tryAgain } = useRetry(() => {
      retry();
      setResponse(new Promise<void>((resolve) => (answer = resolve)));
    });
    return (
      <>
        {response && <Wait response={response} />}
        <button onClick={tryAgain}>{trying ? "en cours" : "prêt"}</button>
      </>
    );
  }
  render(<Harness />);
  const button = screen.getByRole("button");
  await act(async () => button.click());
  expect(button.textContent).toBe("en cours");
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS));
  expect(button.textContent).toBe("prêt");
  await act(async () => answer());

  await act(async () => button.click());
  expect(retry).toHaveBeenCalledTimes(2);
  expect(button.textContent).toBe("en cours");
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS - 1));
  expect(button.textContent).toBe("en cours");
  await act(async () => vi.advanceTimersByTime(1));
  expect(button.textContent).toBe("prêt");
});
