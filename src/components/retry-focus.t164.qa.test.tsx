// @vitest-environment jsdom
// T164 (QA) : cas limites des trois garde-fous du focus après « Réessayer ».
// Essais successifs, essai réussi puis nouvelle panne, adresse (fragment seul,
// paramètres dans un autre ordre, aller-retour pendant l'essai, chemin avec
// accent), focus sur un élément retiré du document, limite exacte avec
// `performance.now()` simulé, horloge du système qui avance seule.
// Page de secours (deux boutons, FR/EN) : src/app/error.t164.qa.test.tsx.
import { act, cleanup, render, screen } from "@testing-library/react";
import { use, useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { forgetRetryFocus } from "./retry-focus";
import { RETRY_TIMEOUT_MS } from "./use-retry";

const fr = ERROR_PAGE_TEXTS.fr;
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

/**
 * Comme Next : réponse `false` → page d'erreur neuve (autre instance) ;
 * `true` → la page revient. `fail()` : nouvelle panne sans appui (navigation).
 */
function nextLike(Page: ComponentType<PageProps>) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { attempt: number; response: Promise<boolean> | null };
  let failAgain: () => void = () => undefined;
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
    failAgain = () => setState((s) => ({ attempt: s.attempt + 1, response: null }));
    return <Outcome {...state} retry={retry} />;
  }
  render(<Harness />);
  return {
    answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)),
    fail: () => act(async () => failAgain()),
  };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const retryButton = () => screen.getByRole("button", { name: new RegExp(`^(${fr.retry}|${fr.retrying})$`) });

describe("essais successifs", () => {
  it("trois essais ratés d'affilée à la même adresse : le focus revient à chaque fois, une seule fois par essai", async () => {
    const server = nextLike(ErrorPage);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const before = retryButton();
      await pressKey(before);
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      await server.answer(false);
      await wait(0);
      expect(before.isConnected).toBe(false);
      expect(document.activeElement).toBe(retryButton());
      expect(focus).toHaveBeenCalledTimes(1);
      focus.mockRestore();
    }
  });

  it("essai raté à une autre adresse, puis essai suivant à cette nouvelle adresse : le second remet le focus", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", "/campagnes");
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
    // Nouvel appui, adresse inchangée depuis : cas ordinaire.
    await pressKey(retryButton());
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(retryButton());
  });

  it("essai réussi puis nouvelle panne (sans appui) à la même adresse : rien ne bouge", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await server.answer(true);
    await wait(0);
    expect(screen.getByText("page revenue")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await server.fail();
    await wait(0);
    expect(retryButton().textContent).toBe(fr.retry);
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });
});

describe("adresse de l'appui", () => {
  it("paramètres gardés, seul un fragment # ajouté : le focus revient", async () => {
    history.replaceState(null, "", `${START}?jour=2026-03-29&ecran=3`);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", `${START}?jour=2026-03-29&ecran=3#bas`);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("fragment # retiré pendant l'essai : le focus revient", async () => {
    history.replaceState(null, "", `${START}#haut`);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", START);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("mêmes paramètres dans un autre ordre : adresse différente, rien ne bouge (côté prudent)", async () => {
    history.replaceState(null, "", `${START}?a=1&b=2`);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", `${START}?b=2&a=1`);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("« ? » vide ajouté (search reste vide) : même adresse, le focus revient", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", `${START}?`);
    expect(location.search).toBe("");
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("barre oblique finale ajoutée : adresse différente, rien ne bouge", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", `${START}/`);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("aller-retour vers une autre adresse pendant l'essai, revenu avant la réponse : le focus revient", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    history.pushState(null, "", "/campagnes");
    history.pushState(null, "", START);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("chemin avec accent et espace : la même adresse est reconnue, le focus revient", async () => {
    history.replaceState(null, "", "/écrans/vitrine sud");
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });
});

describe("focus perdu", () => {
  it("focus mis sur un champ ensuite retiré du document pendant l'essai : il est perdu, le focus revient", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    field.remove();
    expect(document.activeElement).toBe(document.body);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("champ focalisé puis quitté (focus revenu sur <body>) avant la réponse : le focus revient", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    field.blur();
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("champ focalisé pendant l'essai : il garde le focus, aucun appel à focus()", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(field);
    expect(focus).not.toHaveBeenCalled();
  });
});

describe("limite de 15 s", () => {
  /** `performance.now()` piloté à la main, horloge du système immobile. */
  function controlledPerformance(start: number) {
    let now = start;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    return (ms: number) => {
      now = start + ms;
    };
  }

  it.each([
    [RETRY_TIMEOUT_MS - 0.5, true],
    [RETRY_TIMEOUT_MS, true],
    [RETRY_TIMEOUT_MS + 0.001, false],
    [RETRY_TIMEOUT_MS + 1, false],
  ] as const)("performance.now() avancé de %f ms seul (horloge du système immobile) : focus remis = %s", async (ms, restored) => {
    // Départ en demi-milliseconde : 15 000 pile est exact en virgule flottante.
    const setElapsed = controlledPerformance(123_456.5);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    setElapsed(ms);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(restored ? retryButton() : document.body);
  });

  it("performance.now() qui « recule » (valeur plus petite qu'à l'appui) : l'essai n'est pas prolongé au-delà de l'horloge du système", async () => {
    const setElapsed = controlledPerformance(50_000);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    setElapsed(-40_000);
    vi.setSystemTime(Date.now() + RETRY_TIMEOUT_MS + 1);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    [RETRY_TIMEOUT_MS, true],
    [RETRY_TIMEOUT_MS + 1, false],
    [3_600_000, false],
  ] as const)("horloge du système avancée seule de %i ms (veille) : focus remis = %s", async (ms, restored) => {
    controlledPerformance(1_000);
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() + ms);
    await server.answer(false);
    await wait(0);
    expect(document.activeElement).toBe(restored ? retryButton() : document.body);
  });

  it("horloge du système qui avance d'une heure puis revient à l'heure pendant l'essai : 5 s écoulées, le focus revient", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    const atPress = Date.now();
    vi.setSystemTime(atPress + 3_600_000);
    vi.setSystemTime(atPress);
    await wait(5_000);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });

  it("horloge du système remise une heure en arrière, réponse 14 s après : le focus revient (rien ne casse le cas ordinaire)", async () => {
    const server = nextLike(ErrorPage);
    await pressKey(retryButton());
    vi.setSystemTime(Date.now() - 3_600_000);
    await wait(14_000);
    await server.answer(false);
    expect(document.activeElement).toBe(retryButton());
  });
});
