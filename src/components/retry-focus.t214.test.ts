// @vitest-environment jsdom
// T214 : `rememberRetryFocus` appelé sans `document` (rendu côté serveur)
// oublie aussi un essai retenu avant : une page d'erreur neuve ouverte ensuite
// ne prend plus le focus. `document` est retiré le temps de l'appel
// (`vi.stubGlobal`), puis remis.
// Cas ordinaires : src/components/retry-focus.t115*.test.tsx, retry-focus.t164*.test.tsx.
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetRetryFocus, rememberRetryFocus, RETRY_FOCUS_ATTRIBUTE, useRetryFocus } from "./retry-focus";

const MAX_AGE_MS = 15_000;

beforeEach(() => {
  history.replaceState(null, "", "/ecrans");
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  forgetRetryFocus();
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
});

/** Page d'erreur neuve : un bouton « Réessayer » et le focus après un essai raté. */
function NewErrorPage() {
  useRetryFocus();
  return createElement("button", { type: "button", [RETRY_FOCUS_ATTRIBUTE]: "retry" }, "Réessayer");
}

/** Appui sur « Réessayer » d'une ancienne page, qui disparaît ensuite (le focus retombe sur `<body>`). */
function pressOnOldPage() {
  const old = document.createElement("button");
  old.setAttribute(RETRY_FOCUS_ATTRIBUTE, "retry");
  document.body.append(old);
  old.focus();
  rememberRetryFocus(MAX_AGE_MS);
  old.remove();
  expect(document.activeElement).toBe(document.body);
}

function callWithoutDocument() {
  vi.stubGlobal("document", undefined);
  try {
    expect(typeof document).toBe("undefined");
    rememberRetryFocus(MAX_AGE_MS);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(typeof document).toBe("object");
}

describe("T214 : rememberRetryFocus sans document", () => {
  it("témoin : sans l'appel sans document, la page d'erreur neuve prend le focus", () => {
    pressOnOldPage();
    render(createElement(NewErrorPage));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Réessayer" }));
  });

  it("un essai retenu avant est oublié : la page d'erreur neuve ne prend pas le focus", () => {
    pressOnOldPage();
    callWithoutDocument();
    render(createElement(NewErrorPage));
    screen.getByRole("button", { name: "Réessayer" });
    expect(document.activeElement).toBe(document.body);
  });

  it("rien de retenu : aucune exception, et rien n'est retenu ensuite", () => {
    expect(() => callWithoutDocument()).not.toThrow();
    render(createElement(NewErrorPage));
    expect(document.activeElement).toBe(document.body);
  });
});
