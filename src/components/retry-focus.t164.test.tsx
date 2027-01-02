// @vitest-environment jsdom
// T164 : reprises du focus après un « Réessayer » raté (T115).
// (1) La page neuve ne prend le focus que s'il est perdu (sur `<body>` ou nulle part).
// (2) Elle ne le prend que si elle s'ouvre à la même adresse que l'appui.
// (3) La limite de 15 s se mesure avec `performance.now()` : une horloge du
//     système remise en arrière ne prolonge plus l'essai retenu.
// Cas ordinaire (inchangé) : src/components/retry-focus.t115*.test.tsx.
import { act, cleanup, render, screen } from "@testing-library/react";
import { use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "./retry-focus";
import { RETRY_TIMEOUT_MS, useRetry } from "./use-retry";

const START = "/ecrans";

beforeEach(() => {
  vi.useFakeTimers();
  history.replaceState(null, "", START);
});
afterEach(() => {
  cleanup();
  forgetRetryFocus();
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type PageProps = { error: unknown; retry: () => void };

function SmallErrorPage({ retry }: PageProps) {
  const { trying, tryAgain } = useRetry(retry);
  return (
    <main>
      <div role="alert">panne</div>
      <button type="button" data-retry-focus="retry" onClick={tryAgain} aria-disabled={trying}>
        {trying ? "en cours" : "Réessayer"}
      </button>
    </main>
  );
}

/**
 * Comme Next : réponse `false` → page d'erreur neuve (autre instance). Avec
 * `menu`, un menu reste affiché autour de la page d'erreur (cas d'une page
 * d'erreur placée sous la mise en page des commerçants) : il n'est pas remplacé.
 */
function nextLike(Page: ComponentType<PageProps>, { menu = false } = {}) {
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
    return (
      <>
        {menu && (
          <nav aria-label="Menu principal">
            <a href="#campagnes">Campagnes</a>
          </nav>
        )}
        <Outcome {...state} retry={retry} />
      </>
    );
  }
  render(<Harness />);
  return { answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)) };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const retryButton = () => screen.getByRole("button");
function outsideField() {
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  return field;
}

describe("(1) focus pas perdu : rien ne bouge", () => {
  it("lien du menu resté affiché, focalisé pendant l'essai : il garde le focus, puis l'essai suivant remet le focus comme avant", async () => {
    const server = nextLike(SmallErrorPage, { menu: true });
    const before = retryButton();
    await pressKey(before);
    const link = screen.getByRole("link", { name: "Campagnes" });
    link.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await server.answer(false);
    await wait(0);
    expect(before.isConnected).toBe(false);
    expect(document.activeElement).toBe(link);
    expect(focus).not.toHaveBeenCalled();

    // Essai suivant ordinaire (le bouton garde le focus jusqu'au remplacement) : comme T115.
    await pressKey(retryButton());
    focus.mockClear();
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("champ hors de la page d'erreur focalisé pendant l'essai : il garde le focus, l'essai retenu est oublié", async () => {
    const server = nextLike(SmallErrorPage);
    await pressKey(retryButton());
    const field = outsideField();
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(field);
    // Oublié : une page d'erreur ouverte ensuite, focus revenu sur le début de la page, ne le prend pas.
    field.blur();
    expect(document.activeElement).toBe(document.body);
    render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("(2) page neuve ouverte à une autre adresse : rien ne bouge", () => {
  it.each([
    ["autre page", "/campagnes"],
    ["même page, autres paramètres", `${START}?jour=2026-03-29`],
  ])("%s (retour du navigateur pendant l'essai) : le focus reste au début de la page", async (_name, address) => {
    const server = nextLike(SmallErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", address);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await server.answer(false);
    await wait(0);
    expect(retryButton().textContent).toBe("Réessayer");
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
    // Retour à l'adresse de l'appui ensuite : l'essai retenu a été oublié, rien ne bouge non plus.
    history.pushState(null, "", START);
    cleanup();
    render(<SmallErrorPage error={new Error("x")} retry={() => undefined} />);
    await wait(0);
    expect(focus).not.toHaveBeenCalled();
  });

  it("même adresse (seul le fragment après # change) : le focus revient, comme avant", async () => {
    const server = nextLike(SmallErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", `${START}#haut`);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });
});

describe("(3) limite mesurée avec performance.now()", () => {
  it("horloge du système remise une heure en arrière pendant l'essai : la limite de 15 s compte quand même", async () => {
    const server = nextLike(SmallErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() - 3_600_000);
    await wait(RETRY_TIMEOUT_MS + 1);
    await server.answer(false);
    expect(retryButton().textContent).toBe("Réessayer");
    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    [RETRY_TIMEOUT_MS - 1, true],
    [RETRY_TIMEOUT_MS, true],
    [RETRY_TIMEOUT_MS + 1, false],
  ] as const)("horloge du système remise en arrière, réponse %i ms après l'appui : focus remis = %s", async (ms, restored) => {
    const server = nextLike(SmallErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() - 60_000);
    await wait(ms);
    await server.answer(false);
    expect(document.activeElement).toBe(restored ? retryButton() : document.body);
  });
});
