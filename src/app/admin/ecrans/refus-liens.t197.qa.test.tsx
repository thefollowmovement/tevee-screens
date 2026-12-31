// @vitest-environment jsdom
// T197 QA : rendu du refus « Supprimer l'écran » qui nomme les campagnes de
// clients (nouveau : liens sous le message, comme « Retirer du client »).
// Rendu par le vrai bouton ; seule l'action serveur est simulée. Noms de
// campagne et de client dangereux (balises, guillemets, &, espaces
// insécables, très longs) : texte brut, aucun HTML injecté ; réponses
// successives : pas de lien en trop. Aucune date fixe.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AdminErrorLink, AdminFormState } from "../gestion-actions";
import { DeleteScreenButton } from "./suppression";

const actions = vi.hoisted(() => ({ supprimerEcran: vi.fn() }));
vi.mock("../gestion-actions", () => actions);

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

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  actions.supprimerEcran.mockReset();
  consoleError = vi.spyOn(console, "error");
  onTestFinished(() => consoleError.mockRestore());
});
afterEach(cleanup);

const fiche = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;
const link = (id: string, clientId: string, client: string, name: string): AdminErrorLink => ({
  id,
  href: fiche(clientId),
  label: `Fiche du client «\u00a0${client}\u00a0» (campagne «\u00a0${name}\u00a0»)`,
});

async function deleteOnce(user: ReturnType<typeof userEvent.setup>, count: number) {
  const calls = actions.supprimerEcran.mock.calls.length;
  await user.click(screen.getByRole("button", { name: /Supprimer l'écran/ }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Oui/ }));
  await waitFor(() => expect(actions.supprimerEcran).toHaveBeenCalledTimes(calls + 1));
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(within(alert).queryAllByRole("link")).toHaveLength(count));
  return alert;
}

const shown = (alert: HTMLElement) =>
  within(alert)
    .queryAllByRole("link")
    .map((a) => ({ href: a.getAttribute("href"), label: a.textContent }));

describe("T197 QA : refus de suppression qui nomme les campagnes de clients", () => {
  it("noms dangereux de campagne ET de client : texte brut dans le message et les liens, aucune balise créée", async () => {
    const client = `Chez "Lulu" <img src=x onerror="window.__t197=1">\u00a0& fils`;
    const campaign = `<script>window.__t197=2</script> "Soldes" & l'été ${"très long ".repeat(30).trim()}`;
    const links = [link("c-1", "client-b", client, campaign), link("c-2", "client-c", "Fromagerie Dupont", "Affinage")];
    const message = `Cet écran est encore lié à des campagnes d'un client (client entre parenthèses)\u00a0: ${campaign} (${client}), Affinage (Fromagerie Dupont).`;
    actions.supprimerEcran.mockResolvedValueOnce({ status: "error", message, links } satisfies AdminFormState);
    const user = userEvent.setup();
    render(<DeleteScreenButton screenId="s" screenName="Hall" missingInXibo={false} />);
    const alert = await deleteOnce(user, 2);
    expect(alert.textContent).toContain(message);
    expect(shown(alert)).toEqual(links.map(({ href, label }) => ({ href, label })));
    expect(alert.querySelector("script, img, b")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__t197).toBeUndefined();
    for (const a of within(alert).getAllByRole("link")) {
      expect(a.getAttribute("href")).toMatch(/^\/admin\/clients\/client-[bc]$/);
      // Zone cliquable d'au moins 44 px (min-h-11), comme les liens du retrait.
      expect(a.className).toContain("min-h-11");
    }
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("réponses successives : deux liens, puis un refus sans lien → plus aucun lien ; puis un seul lien → un seul", async () => {
    const two = [link("c-1", "client-b", "Boulangerie Martin", "Soldes"), link("c-2", "client-a", "Le Comptoir", "Soldes")];
    actions.supprimerEcran
      .mockResolvedValueOnce({ status: "error", message: "Refus avec deux campagnes.", links: two })
      .mockResolvedValueOnce({ status: "error", message: "Cet écran est encore lié à une diffusion express." })
      .mockResolvedValueOnce({ status: "error", message: "Refus avec une campagne.", links: [two[1]!] });
    const user = userEvent.setup();
    render(<DeleteScreenButton screenId="s" screenName="Hall" missingInXibo={false} />);
    expect(shown(await deleteOnce(user, 2))).toHaveLength(2);
    const second = await deleteOnce(user, 0);
    await waitFor(() => expect(second).toHaveTextContent("diffusion express"));
    const third = await deleteOnce(user, 1);
    await waitFor(() => expect(third).toHaveTextContent("Refus avec une campagne."));
    expect(shown(third)).toEqual([{ href: two[1]!.href, label: two[1]!.label }]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("liste de liens vide : le message seul, aucun lien ni élément vide cliquable", async () => {
    actions.supprimerEcran.mockResolvedValueOnce({ status: "error", message: "Refus.", links: [] });
    const user = userEvent.setup();
    render(<DeleteScreenButton screenId="s" screenName="Hall" missingInXibo={false} />);
    const alert = await deleteOnce(user, 0);
    expect(alert.querySelectorAll("a")).toHaveLength(0);
  });
});
