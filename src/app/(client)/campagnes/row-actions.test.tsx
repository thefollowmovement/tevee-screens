// @vitest-environment jsdom
// T09c : boutons d'une ligne de « Campagnes » dans un navigateur simulé —
// Pause / Reprendre, Dupliquer, Supprimer avec confirmation, « Réessayer la
// mise à jour » (même statut). Les actions serveur sont simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETION_REQUESTED, DUPLICATED, PAUSED, RESUMED } from "./campaign-state";
import { CampaignRowActions } from "./row-actions";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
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
beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const sent = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls[0]![1] as FormData;

describe("actions d'une campagne", () => {
  it("Pause : envoie la campagne et l'espace, affiche le message", async () => {
    const user = userEvent.setup();
    actions.mettreEnPause.mockResolvedValue({ status: "ok", message: PAUSED });
    render(<CampaignRowActions campaignId="c-1" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />);
    expect(screen.getByRole("link", { name: "Modifier « Promo »" })).toHaveAttribute("href", "/campagnes/c-1/modifier");
    expect(screen.queryByRole("button", { name: /Réessayer/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Pause « Promo »" }));
    expect(await screen.findByRole("status")).toHaveTextContent(PAUSED, { normalizeWhitespace: false });
    expect(sent(actions.mettreEnPause).get("campaignId")).toBe("c-1");
    expect(sent(actions.mettreEnPause).get("espaceClientId")).toBe("espace-a");
  });

  it("en pause : « Reprendre » ; « Réessayer la mise à jour » recliquer la pause (même statut)", async () => {
    const user = userEvent.setup();
    actions.mettreEnPause.mockResolvedValue({ status: "ok", message: PAUSED });
    actions.reprendre.mockResolvedValue({ status: "ok", message: RESUMED });
    render(<CampaignRowActions campaignId="c-2" name="Brunch" espaceClientId="espace-a" paused retry />);
    await user.click(screen.getByRole("button", { name: "Réessayer la mise à jour de « Brunch »" }));
    await waitFor(() => expect(actions.mettreEnPause).toHaveBeenCalledTimes(1));
    expect(actions.reprendre).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Reprendre « Brunch »" }));
    await waitFor(() => expect(actions.reprendre).toHaveBeenCalledTimes(1));
  });

  it("Supprimer demande confirmation : Annuler n'envoie rien, « Oui, supprimer » envoie", async () => {
    const user = userEvent.setup();
    actions.supprimer.mockResolvedValue({ status: "ok", message: DELETION_REQUESTED });
    render(<CampaignRowActions campaignId="c-3" name="Noël" espaceClientId="espace-a" paused={false} retry={false} />);
    await user.click(screen.getByRole("button", { name: "Supprimer « Noël »" }));
    const dialog = await screen.findByRole("dialog", { name: "Supprimer la campagne « Noël »\u00a0?" });
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(dialog).not.toHaveAttribute("open");
    expect(actions.supprimer).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Supprimer « Noël »" }));
    await user.click(await screen.findByRole("button", { name: "Oui, supprimer" }));
    await waitFor(() => expect(actions.supprimer).toHaveBeenCalledTimes(1));
    expect(sent(actions.supprimer).get("campaignId")).toBe("c-3");
    expect(await screen.findByRole("status")).toHaveTextContent(DELETION_REQUESTED, { normalizeWhitespace: false });
  });

  it("refus (autre onglet, introuvable) : message d'erreur visible", async () => {
    const user = userEvent.setup();
    actions.dupliquer.mockResolvedValue({ status: "error", message: "Cette campagne est introuvable." });
    render(<CampaignRowActions campaignId="c-4" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />);
    await user.click(screen.getByRole("button", { name: "Dupliquer « Promo »" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cette campagne est introuvable.");
  });

  it("Dupliquer réussi puis Pause refusée : c'est le refus qui s'affiche", async () => {
    const user = userEvent.setup();
    actions.dupliquer.mockResolvedValue({ status: "ok", message: DUPLICATED("Promo (copie)") });
    actions.mettreEnPause.mockResolvedValue({ status: "error", message: "Cette campagne est en cours de suppression." });
    render(<CampaignRowActions campaignId="c-5" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />);
    await user.click(screen.getByRole("button", { name: "Dupliquer « Promo »" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Copie créée en pause");
    await user.click(screen.getByRole("button", { name: "Pause « Promo »" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cette campagne est en cours de suppression.");
    expect(screen.queryByText(/Copie créée en pause/)).toBeNull();
  });

  it("Dupliquer réussi puis Reprendre refusé : c'est le refus qui s'affiche", async () => {
    const user = userEvent.setup();
    actions.dupliquer.mockResolvedValue({ status: "ok", message: DUPLICATED("Brunch (copie)") });
    actions.reprendre.mockResolvedValue({ status: "error", message: "Choisissez au moins un écran avant de reprendre." });
    render(<CampaignRowActions campaignId="c-6" name="Brunch" espaceClientId="espace-a" paused retry={false} />);
    await user.click(screen.getByRole("button", { name: "Dupliquer « Brunch »" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Copie créée en pause");
    await user.click(screen.getByRole("button", { name: "Reprendre « Brunch »" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choisissez au moins un écran avant de reprendre.");
    expect(screen.queryByText(/Copie créée en pause/)).toBeNull();
  });

  it("Dupliquer réussi puis Pause réussie : c'est le message de la pause qui s'affiche", async () => {
    const user = userEvent.setup();
    actions.dupliquer.mockResolvedValue({ status: "ok", message: DUPLICATED("Promo (copie)") });
    actions.mettreEnPause.mockResolvedValue({ status: "ok", message: PAUSED });
    render(<CampaignRowActions campaignId="c-7" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />);
    await user.click(screen.getByRole("button", { name: "Dupliquer « Promo »" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Copie créée en pause");
    await user.click(screen.getByRole("button", { name: "Pause « Promo »" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(PAUSED, { normalizeWhitespace: false }));
    expect(screen.queryByText(/Copie créée en pause/)).toBeNull();
  });
});
