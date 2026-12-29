// @vitest-environment jsdom
// T115 : focus clavier après un « Réessayer » raté, sur les deux vraies pages
// d'erreur (page de la partie en panne et page de secours de la mise en page).
// Règles détaillées de l'aide : src/components/retry-focus.t115.test.tsx.
// T164 : tous les rendus se font à la racine du document, comme dans Next et
// comme dans error.t115.qa.test.tsx (la page de secours est son propre
// `<html>` ; la page de la partie est sous un `<html><body>` comme la mise en
// page racine). Un rendu ordinaire (dans un `<div>`) avant un rendu sur le
// document empêcherait React d'écouter les clics sur le document.
import { act, screen } from "@testing-library/react";
import { StrictMode, use, useState, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetRetryFocus } from "@/components/retry-focus";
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
  return (next: ReactNode) => act(() => root.render(next));
}

/** Mise en page racine réduite : `<html>` et `<body>`, rien de focalisable. */
const rootLayout = (children: ReactNode) => (
  <html lang="fr">
    <body>{children}</body>
  </html>
);

type PageProps = { error: unknown; retry: () => void };

/** Comme Next : réponse `false` → page d'erreur neuve (autre instance) ; `true` → la page revient. */
function nextLike(Page: ComponentType<PageProps>, { strict = false } = {}) {
  const answers: ((ok: boolean) => void)[] = [];
  type State = { attempt: number; response: Promise<boolean> | null };
  // La page de secours remplace tout le document ; la page de la partie reste sous la mise en page racine.
  const ownDocument = Page === GlobalError;
  function Outcome({ attempt, response, retry }: State & { retry: () => void }) {
    const ok = response ? use(response) : false;
    if (ok) return rootLayout(<p>page revenue</p>);
    const page = <Page key={attempt} error={new Error("x")} retry={retry} />;
    return ownDocument ? page : rootLayout(page);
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
  renderAsDocument(strict ? <StrictMode><Harness /></StrictMode> : <Harness />);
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
  // Champ posé dans le document par React (un champ ajouté à la main serait retiré par le rendu du document).
  const withField = (page: ReactNode) =>
    rootLayout(
      <>
        <input aria-label="champ" />
        {page}
      </>,
    );
  const rerender = renderAsDocument(withField(null));
  const field = screen.getByRole("textbox", { name: "champ" });
  field.focus();
  rerender(withField(<ErrorPage error={new Error("x")} retry={() => undefined} />));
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
