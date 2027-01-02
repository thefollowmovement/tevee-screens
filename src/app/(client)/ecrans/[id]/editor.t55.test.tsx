// @vitest-environment jsdom
// T55 : barre du bas de « Modifier l'écran ». La question « Annuler les
// modifications ? » et la barre prennent la même place : le second clic d'un
// double clic ne doit ni annuler, ni publier. Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PublishBar } from "./editor";

const actions = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  annulerModifications: vi.fn(),
  modifierElement: vi.fn(),
  publierEcran: vi.fn(),
  reordonnerElements: vi.fn(),
  retirerElement: vi.fn(),
}));
vi.mock("./actions", () => actions);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset().mockResolvedValue({ status: "ok", message: "Fait." });
  render(<PublishBar screenId="e-1" espaceClientId="espace-a" pendingChanges={2} />);
});
afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });
/** Appui complet, au rang donné dans la série (2 = second clic d'un double clic). */
const press = (name: string, detail: number) => {
  fireEvent.mouseDown(button(name), { detail });
  fireEvent.mouseUp(button(name), { detail });
  fireEvent.click(button(name), { detail });
};
const YES = "Oui, annuler les modifications";
const NO = "Non, garder mes modifications";
const PUBLISH = "Publier sur l'écran";

it("double clic sur « Annuler » : rien n'est annulé, la question reste ; un vrai clic sur « Oui » annule une fois", async () => {
  press("Annuler", 1);
  press(YES, 2);
  press(NO, 3);
  expect(button(YES)).toBeEnabled();
  expect(actions.annulerModifications).not.toHaveBeenCalled();
  press(YES, 1);
  // La réponse remet la barre : « Publier » est revenu avant le second clic.
  await screen.findByRole("button", { name: PUBLISH });
  press(PUBLISH, 2);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Fait."));
  expect(actions.annulerModifications).toHaveBeenCalledTimes(1);
  expect(actions.publierEcran).not.toHaveBeenCalled();
});

it("double clic sur « Non » : rien n'est publié ; un vrai clic sur « Publier » publie", async () => {
  press("Annuler", 1);
  press(NO, 1);
  press(PUBLISH, 2);
  expect(button(PUBLISH)).toBeEnabled();
  expect(actions.publierEcran).not.toHaveBeenCalled();
  press(PUBLISH, 1);
  await waitFor(() => expect(actions.publierEcran).toHaveBeenCalledTimes(1));
});

it("clavier (clic sans souris) : annuler puis confirmer marche du premier coup", async () => {
  fireEvent.click(button("Annuler"), { detail: 0 });
  fireEvent.click(button(YES), { detail: 0 });
  await waitFor(() => expect(actions.annulerModifications).toHaveBeenCalledTimes(1));
});

it("double clic commencé dans la liste : arrivé sur la barre, il ne publie pas, n'annule pas, n'ouvre ni ne ferme la question", async () => {
  // Le premier clic est tombé ailleurs (« Ajouter ») : la barre n'ignore encore rien.
  press(PUBLISH, 2);
  press("Annuler", 2);
  expect(button(PUBLISH)).toBeEnabled();
  press("Annuler", 1);
  fireEvent.mouseDown(document.body, { detail: 1 });
  press(YES, 2);
  press(NO, 2);
  expect(button(YES)).toBeEnabled();
  expect(actions.publierEcran).not.toHaveBeenCalled();
  expect(actions.annulerModifications).not.toHaveBeenCalled();
  press(YES, 1);
  await waitFor(() => expect(actions.annulerModifications).toHaveBeenCalledTimes(1));
});
