// @vitest-environment jsdom
// T10b2a : bouton d'une diffusion de la liste dans un navigateur simulé —
// « Arrêter » avec confirmation, « Réessayer l'arrêt » sans confirmation sur
// « Arrêt en cours ». L'action serveur est simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPRESS_ALREADY_OVER_MESSAGE, EXPRESS_CANCEL_REQUESTED } from "./express-state";
import { ExpressRowActions } from "./row-actions";

const actions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./actions", () => actions);

beforeAll(() => {
  // jsdom ne gère pas toujours la boîte de dialogue modale.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
beforeEach(() => actions.annulerDiffusion.mockReset());
afterEach(cleanup);

const sent = () => actions.annulerDiffusion.mock.calls[0]![1] as FormData;

describe("bouton d'une diffusion express", () => {
  it("« Arrêter » : rien n'est envoyé avant la confirmation ; « Oui, arrêter » envoie la diffusion et l'espace", async () => {
    const user = userEvent.setup();
    actions.annulerDiffusion.mockResolvedValue({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    render(<ExpressRowActions broadcastId="d-1" mediaName="Promo café" espaceClientId="espace-a" stopping={false} />);
    expect(screen.queryByRole("button", { name: /Réessayer/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Arrêter « Promo café »" }));
    expect(actions.annulerDiffusion).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Arrêter la diffusion « Promo café »\u00a0?" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(actions.annulerDiffusion).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Arrêter « Promo café »" }));
    await user.click(screen.getByRole("button", { name: "Oui, arrêter" }));
    await waitFor(() => expect(actions.annulerDiffusion).toHaveBeenCalledTimes(1));
    expect(sent().get("id")).toBe("d-1");
    expect(sent().get("espaceClientId")).toBe("espace-a");
    expect(await screen.findByRole("status")).toHaveTextContent(EXPRESS_CANCEL_REQUESTED, { normalizeWhitespace: false });
  });

  it("« Arrêt en cours » : « Réessayer l'arrêt » relance sans confirmation et affiche un refus", async () => {
    const user = userEvent.setup();
    actions.annulerDiffusion.mockResolvedValue({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
    render(<ExpressRowActions broadcastId="d-2" mediaName="Promo café" espaceClientId="espace-a" stopping />);
    expect(screen.queryByRole("button", { name: /^Arrêter/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Réessayer l'arrêt de « Promo café »" }));
    await waitFor(() => expect(actions.annulerDiffusion).toHaveBeenCalledTimes(1));
    expect(sent().get("id")).toBe("d-2");
    expect(await screen.findByRole("alert")).toHaveTextContent(EXPRESS_ALREADY_OVER_MESSAGE, { normalizeWhitespace: false });
  });
});
