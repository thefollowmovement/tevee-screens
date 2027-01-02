// @vitest-environment jsdom
// T197 : le refus « Supprimer l'écran » affiche un lien par campagne nommée,
// vers la fiche de son client (même présentation que le refus du retrait,
// T108a / T149). Rendu par le vrai bouton ; seule l'action serveur est
// simulée. Aucune date fixe.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AdminErrorLink, AdminFormState } from "../gestion-actions";
import { DeleteScreenButton } from "./suppression";

const actions = vi.hoisted(() => ({ supprimerEcran: vi.fn() }));
vi.mock("../gestion-actions", () => actions);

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

beforeEach(() => void actions.supprimerEcran.mockReset());
afterEach(cleanup);

const link = (id: string, clientId: string, client: string, name: string): AdminErrorLink => ({
  id,
  href: `/admin/clients/${encodeURIComponent(clientId)}`,
  label: `Fiche du client «\u00a0${client}\u00a0» (campagne «\u00a0${name}\u00a0»)`,
});

it("deux campagnes du même nom chez deux clients : deux liens, chacun vers la fiche de son client, sans clé en double", async () => {
  const links = [link("camp-1", "client-b", "Boulangerie Martin", "Soldes"), link("camp-2", "client-a", "Le Comptoir", "Soldes")];
  const refusal: AdminFormState = { status: "error", message: "Cet écran est encore lié à des campagnes d'un client.", links };
  actions.supprimerEcran.mockResolvedValueOnce(refusal);
  const consoleError = vi.spyOn(console, "error");
  onTestFinished(() => consoleError.mockRestore());
  const user = userEvent.setup();
  render(<DeleteScreenButton screenId="s" screenName="Hall" missingInXibo={false} />);

  await user.click(screen.getByRole("button", { name: /Supprimer l'écran/ }));
  const dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: /Oui/ }));
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(within(alert).getAllByRole("link")).toHaveLength(2));
  expect(alert).toHaveTextContent("Cet écran est encore lié à des campagnes d'un client.");
  expect(within(alert).getAllByRole("link").map((a) => ({ href: a.getAttribute("href"), label: a.textContent }))).toEqual(
    links.map(({ href, label }) => ({ href, label })),
  );
  expect(consoleError).not.toHaveBeenCalled();
});

it("refus sans lien : le message seul, aucun lien", async () => {
  actions.supprimerEcran.mockResolvedValueOnce({ status: "error", message: "Cet écran est attribué à un client." });
  const user = userEvent.setup();
  render(<DeleteScreenButton screenId="s" screenName="Hall" missingInXibo={false} />);
  await user.click(screen.getByRole("button", { name: /Supprimer l'écran/ }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Oui/ }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).queryAllByRole("link")).toHaveLength(0);
});
