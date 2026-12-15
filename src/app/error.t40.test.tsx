// @vitest-environment jsdom
// T40 : page d'erreur imprévue dans le navigateur : langue lue sur
// `<html lang>`, bouton « Réessayer » de Next, aucune trace de l'erreur.
import { readFile } from "node:fs/promises";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { use, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { RETRY_TIMEOUT_MS } from "@/components/use-retry";
import ErrorPage from "./error";
import GlobalError from "./global-error";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  document.documentElement.lang = "";
});

const error = Object.assign(new Error("secret ECONNREFUSED 10.0.0.1"), { digest: "1234567890" });

it.each([
  ["fr", "fr"],
  ["en", "en"],
  ["", "fr"],
] as const)("<html lang=\"%s\"> : page en « %s », rien de l'erreur", async (lang, locale) => {
  document.documentElement.lang = lang;
  const retry = vi.fn();
  render(<ErrorPage error={error} retry={retry} />);
  const t = ERROR_PAGE_TEXTS[locale];
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(t.heading);
  // Texte exact de toute la page : ni message, ni code (jargon : src/i18n/error-page.t40.test.ts).
  expect(document.body.textContent).toBe(`tevee${t.heading}${t.text}${t.retry}${t.home}`);
  expect(screen.getByRole("link", { name: t.home }).getAttribute("href")).toBe("/");
  const button = screen.getByRole("button", { name: t.retry });
  expect(retry).not.toHaveBeenCalled();
  await userEvent.click(button);
  expect(retry).toHaveBeenCalledTimes(1);
});

it("une erreur qui n'est pas un objet Error (valeur quelconque) ne casse pas la page", () => {
  render(<ErrorPage error={undefined} retry={() => undefined} />);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(ERROR_PAGE_TEXTS.fr.heading);
});

it("n'embarque pas les dictionnaires complets (chargée avec chaque page)", async () => {
  for (const file of ["src/app/error.tsx", "src/app/global-error.tsx", "src/i18n/error-page.ts", "src/components/message-page.tsx", "src/components/use-retry.ts"]) {
    expect(await readFile(file, "utf8"), file).not.toMatch(/from "(@\/i18n|\.\/index|@\/server[^"]*|@\/i18n\/(fr|en|index))"/);
  }
});

/** Comme Next : `retry` change un état dans la transition, et la page attend la réponse du serveur (`use`). */
function slowServer(Page: typeof ErrorPage) {
  const retry = vi.fn();
  let answer = () => undefined as void;
  function Wait({ response }: { response: Promise<void> }) {
    use(response);
    return null;
  }
  function Harness() {
    const [response, setResponse] = useState<Promise<void> | null>(null);
    const ask = () => {
      retry();
      setResponse(new Promise<void>((resolve) => (answer = resolve)));
    };
    return (
      <>
        {response && <Wait response={response} />}
        <Page error={error} retry={ask} />
      </>
    );
  }
  return { retry, Harness, answer: () => act(async () => answer()) };
}

const t = ERROR_PAGE_TEXTS.fr;
/** Pas `userEvent` : dans jsdom, une transition en attente lancée par lui ne se termine jamais, même avec un simple `useTransition`. */
const press = (button: HTMLElement) => act(async () => button.click());

it("pendant l'essai : « Nouvel essai… », un seul appel malgré d'autres appuis ; si la panne dure, le bouton revient", async () => {
  const { retry, Harness, answer } = slowServer(ErrorPage);
  render(<Harness />);
  const button = screen.getByRole("button");
  expect(button.getAttribute("aria-disabled")).toBe("false");
  await press(button);
  expect(button.textContent).toBe(t.retrying);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await press(button);
  await press(button);
  expect(retry).toHaveBeenCalledTimes(1);
  await answer();
  expect(button.textContent).toBe(t.retry);
  expect(button.getAttribute("aria-disabled")).toBe("false");
  await press(button);
  expect(retry).toHaveBeenCalledTimes(2);
});

it("serveur muet : le bouton redevient utilisable au bout du délai", async () => {
  vi.useFakeTimers();
  const { Harness } = slowServer(ErrorPage);
  render(<Harness />);
  const button = screen.getByRole("button");
  await press(button);
  await act(async () => vi.advanceTimersByTime(RETRY_TIMEOUT_MS - 1));
  expect(button.textContent).toBe(t.retrying);
  await act(async () => vi.advanceTimersByTime(1));
  expect(button.textContent).toBe(t.retry);
  expect(button.getAttribute("aria-disabled")).toBe("false");
});

it("message annoncé aux lecteurs d'écran (titre et phrase, sans les boutons)", () => {
  render(<ErrorPage error={error} retry={() => undefined} />);
  expect(screen.getByRole("alert").textContent).toBe(`${t.heading}${t.text}`);
});

it("panne de la mise en page racine : les deux boutons montrent l'essai, chacun dans sa langue", async () => {
  const { retry, Harness, answer } = slowServer(GlobalError);
  // `<html>` dans `<div>` : avertissement attendu de React, sans effet ici.
  const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    render(<Harness />);
    const buttons = screen.getAllByRole("button");
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    await press(buttons[0]!);
    expect(buttons.map((b) => b.textContent)).toEqual([t.retrying, ERROR_PAGE_TEXTS.en.retrying]);
    await press(buttons[1]!);
    expect(retry).toHaveBeenCalledTimes(1);
    await answer();
    expect(buttons.map((b) => b.textContent)).toEqual([t.retry, ERROR_PAGE_TEXTS.en.retry]);
  } finally {
    warning.mockRestore();
  }
});
