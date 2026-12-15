// @vitest-environment jsdom
// T40 : page d'erreur imprévue dans le navigateur : langue lue sur
// `<html lang>`, bouton « Réessayer » de Next, aucune trace de l'erreur.
import { readFile } from "node:fs/promises";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import ErrorPage from "./error";

afterEach(() => {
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
  // Texte exact de toute la page : ni message, ni code (jargon vérifié dans pages-erreur.t40.test.tsx).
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
  for (const file of ["src/app/error.tsx", "src/app/global-error.tsx", "src/i18n/error-page.ts", "src/components/message-page.tsx"]) {
    expect(await readFile(file, "utf8"), file).not.toMatch(/from "(@\/i18n|\.\/index|@\/server[^"]*|@\/i18n\/(fr|en|index))"/);
  }
});
