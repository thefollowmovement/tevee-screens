// @vitest-environment jsdom
// QA T55 : la barre du bas est plus haute quand elle pose la question « Annuler
// les modifications ? ». En se refermant, elle découvre la liste de l'écran
// (« Monter », « Descendre », « Retirer » : effet immédiat). La fin d'un double
// clic sur « Oui » ou « Non » ne doit pas les atteindre. Actions simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PublishBar } from "./editor";

const discard = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({
  ajouterMedia: vi.fn(),
  annulerModifications: discard,
  modifierElement: vi.fn(),
  publierEcran: vi.fn(),
  reordonnerElements: vi.fn(),
  retirerElement: vi.fn(),
}));

const behind = vi.fn();
beforeEach(() => {
  behind.mockReset();
  discard.mockReset().mockResolvedValue({ status: "ok", message: "Fait." });
  render(
    <>
      <button type="button" onClick={behind}>
        Descendre
      </button>
      <PublishBar screenId="e-1" espaceClientId="espace-a" pendingChanges={2} />
    </>,
  );
});
afterEach(cleanup);

/** Appui complet, au rang donné dans la série (2 = second clic d'un double clic). */
const press = (name: string, detail: number) => {
  const button = screen.getByRole("button", { name });
  fireEvent.mouseDown(button, { detail });
  fireEvent.mouseUp(button, { detail });
  fireEvent.click(button, { detail });
};

it.each(["Oui, annuler les modifications", "Non, garder mes modifications"])(
  "double clic sur « %s » : le bouton découvert derrière la barre ne reçoit rien, un vrai clic ensuite marche",
  async (name) => {
    press("Annuler", 1);
    press(name, 1);
    await screen.findByRole("button", { name: "Publier sur l'écran" });
    press("Descendre", 2);
    expect(behind).not.toHaveBeenCalled();
    press("Descendre", 1);
    expect(behind).toHaveBeenCalledTimes(1);
  },
);

it("double clic sur « Non » : la question ne se rouvre pas", async () => {
  press("Annuler", 1);
  press("Non, garder mes modifications", 1);
  press("Annuler", 2);
  expect(screen.queryByRole("button", { name: "Oui, annuler les modifications" })).toBeNull();
  press("Annuler", 1);
  expect(screen.getByRole("button", { name: "Oui, annuler les modifications" })).toBeEnabled();
});
