// @vitest-environment jsdom
// T149 : liens du refus « l'écran fait encore partie de ces campagnes » (T108a).
// Deux campagnes du même nom ne doivent ni produire de clé React en double
// (avertissement, lien perdu ou mal recyclé à la réponse suivante) ni se
// confondre : un lien par campagne, chacun vers la fiche de son client.
// Rendu par le vrai bouton « Retirer du client » ; seules les actions serveur
// sont simulées. Aucune date fixe.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AdminErrorLink, AdminFormState } from "../gestion-actions";
import { RemoveButton } from "./formulaires";

const actions = vi.hoisted(() => ({
  attribuerEcran: vi.fn(),
  changerRestaurantEcran: vi.fn(),
  relancerPreparation: vi.fn(),
  retirerEcran: vi.fn(),
}));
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

beforeEach(() => void actions.retirerEcran.mockReset());
afterEach(cleanup);

const clientA = "client-a";
const clientB = "client-b";
const fiche = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;
const link = (id: string, clientId: string, name: string): AdminErrorLink => ({
  id,
  href: fiche(clientId),
  label: `Fiche du client de la campagne «\u00a0${name}\u00a0»`,
});
const refusal = (links: AdminErrorLink[]): AdminFormState => ({
  status: "error",
  message: "Cet écran fait encore partie de campagnes de son client actuel.",
  links,
});

/** Ouvre la confirmation et confirme ; attend le refus affiché. */
async function removeOnce(user: ReturnType<typeof userEvent.setup>, expectedCount: number) {
  await user.click(screen.getAllByRole("button", { name: /Retirer du client/ })[0]!);
  const dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Oui, retirer l'écran" }));
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(within(alert).getAllByRole("link")).toHaveLength(expectedCount));
  return within(alert).getAllByRole("link").map((a) => ({ href: a.getAttribute("href"), label: a.textContent }));
}

it("deux campagnes bloquantes du même nom et une autre : trois liens, chacun vers la bonne fiche, sans clé en double", async () => {
  // Le serveur ne cite que des campagnes du client actuel de l'écran : une
  // campagne d'un autre client dans le même refus est un cas artificiel (jamais
  // produit par le serveur), posé seulement pour vérifier que chaque lien garde
  // sa propre adresse.
  const first = [link("camp-1", clientA, "Soldes"), link("camp-2", clientB, "Soldes"), link("camp-3", clientA, "Happy hour")];
  // Réponse suivante : la première « Soldes » est partie, l'ordre change.
  const second = [link("camp-3", clientA, "Happy hour"), link("camp-2", clientB, "Soldes")];
  const consoleError = vi.spyOn(console, "error");
  onTestFinished(() => consoleError.mockRestore());
  actions.retirerEcran.mockResolvedValueOnce(refusal(first)).mockResolvedValueOnce(refusal(second));
  const user = userEvent.setup();
  render(<RemoveButton expected={{ screenId: "s", clientId: clientA, latestJobId: null }} screenName="Vitrine" clientName="Le Comptoir" />);

  expect(await removeOnce(user, 3)).toEqual(first.map(({ href, label }) => ({ href, label })));
  expect(await removeOnce(user, 2)).toEqual(second.map(({ href, label }) => ({ href, label })));
  expect(actions.retirerEcran).toHaveBeenCalledTimes(2);
  // Aucun avertissement de React (dont « two children with the same key »).
  expect(consoleError).not.toHaveBeenCalled();
});
