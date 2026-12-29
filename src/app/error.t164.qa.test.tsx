// @vitest-environment jsdom
// T164 (QA) : page de secours (deux boutons « Réessayer », FR puis EN) avec
// les garde-fous de T164 : adresse changée pendant l'essai, fragment seul,
// essai lancé à la souris puis focus mis sur le lien « accueil » de la page
// neuve, limite exacte, mode strict.
// Attention : tous les rendus de ce fichier passent par `renderAsDocument`
// (voir l'en-tête de error.t115.qa.test.tsx).
import { act, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "@/components/retry-focus";
import { RETRY_TIMEOUT_MS } from "@/components/use-retry";
import { ERROR_PAGE_TEXTS, type ErrorPageTexts } from "@/i18n/error-page";
import GlobalError from "./global-error";

const fr = ERROR_PAGE_TEXTS.fr;
const en = ERROR_PAGE_TEXTS.en;
const START = "/ecrans?jour=2026-10-25";

const roots: Root[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  history.replaceState(null, "", START);
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  forgetRetryFocus();
  history.replaceState(null, "", "/");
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
  return { answer: (ok: boolean) => act(async () => answers.at(-1)!(ok)) };
}

const pressKey = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const button = (texts: ErrorPageTexts) => screen.getByRole("button", { name: texts.retry });

it.each([
  ["fr", false, "/campagnes"],
  ["en", false, "/campagnes"],
  ["fr", true, "/ecrans?jour=2026-10-26"],
  ["en", true, "/ecrans"],
] as const)("page de secours, bouton %s, mode strict %s, adresse devenue %s pendant l'essai : rien ne bouge", async (lang, strict, address) => {
  const server = nextLike(GlobalError, { strict });
  const before = button(ERROR_PAGE_TEXTS[lang]);
  await pressKey(before);
  history.pushState(null, "", address);
  const focus = vi.spyOn(HTMLElement.prototype, "focus");
  await server.answer(false);
  await wait(0);
  expect(before.isConnected).toBe(false);
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  expect(document.activeElement).toBe(document.body);
  expect(focus).not.toHaveBeenCalled();
});

it.each(["fr", "en"] as const)("page de secours, bouton %s, seul un fragment # ajouté pendant l'essai : focus sur le bouton de la même langue", async (lang) => {
  const server = nextLike(GlobalError);
  await pressKey(button(ERROR_PAGE_TEXTS[lang]));
  history.pushState(null, "", `${START}#aide`);
  await server.answer(false);
  expect(document.activeElement).toBe(button(ERROR_PAGE_TEXTS[lang]));
});

it("page de secours : essai anglais à une autre adresse (rien ne bouge), puis essai français à la nouvelle adresse : focus sur le bouton français", async () => {
  const server = nextLike(GlobalError);
  await pressKey(button(en));
  history.pushState(null, "", "/campagnes");
  await server.answer(false);
  await wait(0);
  expect(document.activeElement).toBe(document.body);
  await pressKey(button(fr));
  await server.answer(false);
  expect(document.activeElement).toBe(button(fr));
});

it("page de secours : appui à la souris sans focus (aucun bouton n'a le focus) : focus sur le premier bouton, en français", async () => {
  const server = nextLike(GlobalError);
  expect(document.activeElement).toBe(document.body);
  await act(async () => button(en).click());
  await server.answer(false);
  expect(document.activeElement).toBe(button(fr));
});

it.each([
  [RETRY_TIMEOUT_MS, true],
  [RETRY_TIMEOUT_MS + 1, false],
] as const)("page de secours, bouton anglais, réponse %i ms après l'appui, horloge du système remise en arrière : focus remis = %s", async (ms, restored) => {
  const server = nextLike(GlobalError);
  await pressKey(button(en));
  vi.setSystemTime(Date.now() - 600_000);
  await wait(ms);
  await server.answer(false);
  expect(document.activeElement).toBe(restored ? button(en) : document.body);
});
