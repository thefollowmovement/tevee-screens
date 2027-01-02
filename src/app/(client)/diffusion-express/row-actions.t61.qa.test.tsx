// @vitest-environment jsdom
// QA T61 : message caché pendant la demande, dans les cas mêlés : double clic,
// page rafraîchie avant la réponse (« Arrêter » devient « Réessayer l'arrêt »),
// Échap pendant l'envoi, deux diffusions l'une sous l'autre. Réponses retenues.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ExpressRowActions } from "./row-actions";

const annulerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion }));

beforeAll(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
beforeEach(() => annulerDiffusion.mockReset());
afterEach(cleanup);

const REFUSED = { status: "error", message: "Refusé." };
const ACCEPTED = { status: "ok", message: "Accepté." };
function held() {
  let answer: (value: unknown) => void = () => undefined;
  annulerDiffusion.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (value: unknown) => act(async () => answer(value));
}
const row = (stopping: boolean, id = "d-1", name = "Promo") => (
  <ExpressRowActions broadcastId={id} mediaName={name} espaceClientId="espace-a" stopping={stopping} />
);
const button = (name: RegExp) => screen.getByRole("button", { name });
const message = () => screen.queryByRole("alert") ?? screen.queryByRole("status");

it("« Réessayer l'arrêt » après un refus, en double clic : une seule demande, aucun ancien message, puis la réponse", async () => {
  annulerDiffusion.mockResolvedValueOnce(REFUSED);
  render(row(true));
  await userEvent.click(button(/^Réessayer/));
  expect(message()).toHaveTextContent("Refusé.");
  const answer = held();
  await userEvent.dblClick(button(/^Réessayer/));
  expect(annulerDiffusion).toHaveBeenCalledTimes(2);
  expect(button(/^Réessayer/)).toBeDisabled();
  expect(message()).toBeNull();
  await answer(ACCEPTED);
  expect(screen.getByRole("status")).toHaveTextContent("Accepté.");
  expect(button(/^Réessayer/)).toBeEnabled();
});

it("« Arrêter » refusé, relancé : la fenêtre reste ouverte boutons inactifs (T55), l'ancien refus est parti, puis elle se ferme sur la réponse", async () => {
  annulerDiffusion.mockResolvedValueOnce(REFUSED);
  render(row(false));
  await userEvent.click(button(/^Arrêter/));
  await userEvent.click(button(/^Oui, arrêter/));
  expect(message()).toHaveTextContent("Refusé.");
  // Ouvrir la fenêtre, puis renoncer : rien n'est demandé, la dernière réponse reste.
  await userEvent.click(button(/^Arrêter/));
  await userEvent.click(button(/^Annuler/));
  expect(screen.getByText("Refusé.")).toBeInTheDocument();

  const answer = held();
  await userEvent.click(button(/^Arrêter/));
  await userEvent.dblClick(button(/^Oui, arrêter/));
  expect(annulerDiffusion).toHaveBeenCalledTimes(2);
  const dialog = screen.getByRole("dialog");
  for (const b of within(dialog).getAllByRole("button")) expect(b).toBeDisabled();
  expect(screen.queryByText("Refusé.")).toBeNull();
  // Échap pendant l'envoi : toujours aucun ancien refus derrière la fenêtre.
  act(() => (dialog as HTMLDialogElement).close());
  expect(message()).toBeNull();
  expect(button(/^Arrêter/)).toBeDisabled();
  await answer(REFUSED);
  expect(screen.getByRole("alert")).toHaveTextContent("Refusé.");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("page rafraîchie avant la réponse : « Réessayer l'arrêt » reste inactif et sans message, puis la réponse s'affiche", async () => {
  const answer = held();
  const { rerender } = render(row(false));
  await userEvent.click(button(/^Arrêter/));
  await userEvent.click(button(/^Oui, arrêter/));
  rerender(row(true));
  expect(button(/^Réessayer/)).toBeDisabled();
  expect(message()).toBeNull();
  await answer(ACCEPTED);
  expect(screen.getByRole("status")).toHaveTextContent("Accepté.");
  expect(button(/^Réessayer/)).toBeEnabled();
});

it("deux diffusions : relancer l'une ne cache pas la réponse de l'autre", async () => {
  annulerDiffusion.mockResolvedValue(REFUSED);
  render(
    <>
      {row(true, "d-1", "Promo")}
      {row(true, "d-2", "Menu")}
    </>,
  );
  await userEvent.click(button(/Promo/));
  await userEvent.click(button(/Menu/));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  const answer = held();
  await userEvent.click(button(/Menu/));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  await answer(ACCEPTED);
  expect(screen.getByRole("alert")).toHaveTextContent("Refusé.");
  expect(screen.getByRole("status")).toHaveTextContent("Accepté.");
});
