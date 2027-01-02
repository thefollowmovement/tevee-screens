// @vitest-environment jsdom
// QA T40 : page d'erreur imprévue avec un `<html lang>` absent ou inattendu
// (traducteur du navigateur), des erreurs bizarres et un « Réessayer » insistant.
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import ErrorPage from "./error";
import GlobalError from "./global-error";

const fr = ERROR_PAGE_TEXTS.fr;

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("lang");
});

it.each([null, "de", "EN", "en-US", "fr-FR", "x-klingon", "<script>", "__proto__", "constructor"])("<html lang> = %s : page en français, complète", (lang) => {
  if (lang === null) document.documentElement.removeAttribute("lang");
  else document.documentElement.lang = lang;
  render(<ErrorPage error={new Error("x")} retry={() => undefined} />);
  expect(document.body.textContent).toBe(`tevee${fr.heading}${fr.text}${fr.retry}${fr.home}`);
});

it.each([
  ["texte", "SELECT secret FROM users"],
  ["null", null],
  ["objet avec une cause", Object.assign(new Error("Failed query: secret"), { cause: new Error("secret"), digest: "secret" })],
  ["message qui casse", { get message() { throw new Error("secret"); } }],
])("erreur « %s » : jamais montrée, ni par la page, ni par celle de la mise en page racine", (_name, error) => {
  render(<ErrorPage error={error} retry={() => undefined} />);
  expect(document.documentElement.outerHTML).not.toMatch(/secret|SELECT/);
  expect(renderToString(<GlobalError error={error} retry={() => undefined} />)).not.toMatch(/secret|SELECT/);
});

it("« Réessayer » : rien n'est passé à Next, et plusieurs appuis de suite ne cassent rien", async () => {
  const retry = vi.fn();
  render(<ErrorPage error={new Error("x")} retry={retry} />);
  const button = screen.getByRole("button", { name: fr.retry });
  await userEvent.tripleClick(button);
  expect(retry.mock.calls).toEqual([[], [], []]);
});

it("rendu côté serveur (avant le navigateur) : en français, sans planter", () => {
  expect(renderToString(<ErrorPage error={new Error("secret")} retry={() => undefined} />)).toContain("Réessayer");
});
