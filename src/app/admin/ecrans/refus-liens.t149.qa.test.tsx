// @vitest-environment jsdom
// T149 QA : cas limites du rendu des liens sous le refus « l'écran fait encore
// partie de ces campagnes » (T108a). Rendu par les vrais formulaires
// (« Retirer du client » et « Attribuer / changer de client ») ; seules les
// actions serveur sont simulées. Noms vides, très longs, dangereux, une seule
// campagne, liste vide, réponses successives (pas de lien en trop, chaque lien
// garde son élément d'une réponse à l'autre). Aucune date fixe.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AdminErrorLink, AdminFormState } from "../gestion-actions";
import { AssignForm, RemoveButton } from "./formulaires";

const actions = vi.hoisted(() => ({
  attribuerEcran: vi.fn(),
  changerRestaurantEcran: vi.fn(),
  relancerPreparation: vi.fn(),
  retirerEcran: vi.fn(),
}));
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
  actions.retirerEcran.mockReset();
  actions.attribuerEcran.mockReset();
  consoleError = vi.spyOn(console, "error");
  onTestFinished(() => consoleError.mockRestore());
});
afterEach(cleanup);

const clientA = "client-a";
const fiche = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;
const label = (name: string) => `Fiche du client de la campagne «\u00a0${name}\u00a0»`;
const link = (id: string, name: string, clientId = clientA): AdminErrorLink => ({ id, href: fiche(clientId), label: label(name) });
const MESSAGE = "Cet écran fait encore partie de campagnes de son client actuel.";
const refusal = (links?: AdminErrorLink[]): AdminFormState =>
  links === undefined ? { status: "error", message: MESSAGE } : { status: "error", message: MESSAGE, links };

function renderRemove() {
  render(<RemoveButton expected={{ screenId: "s", clientId: clientA, latestJobId: null }} screenName="Vitrine" clientName="Le Comptoir" />);
}

/** Confirme « Retirer du client » et renvoie l'alerte affichée une fois `count` liens présents. */
async function removeOnce(user: ReturnType<typeof userEvent.setup>, count: number) {
  const calls = actions.retirerEcran.mock.calls.length;
  await user.click(screen.getAllByRole("button", { name: /Retirer du client/ })[0]!);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Oui, retirer l'écran" }));
  await waitFor(() => expect(actions.retirerEcran).toHaveBeenCalledTimes(calls + 1));
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(within(alert).queryAllByRole("link")).toHaveLength(count));
  // Le bouton est revenu (réponse traitée).
  await waitFor(() => expect(screen.getAllByRole("button", { name: /Retirer du client/ })[0]).toBeEnabled());
  return alert;
}

const shown = (alert: HTMLElement) =>
  within(alert)
    .queryAllByRole("link")
    .map((a) => ({ href: a.getAttribute("href"), label: a.textContent }));
const expected = (links: AdminErrorLink[]) => links.map(({ href, label: l }) => ({ href, label: l }));

describe("T149 QA : noms des campagnes affichés tels quels", () => {
  it("nom vide, très long, avec <script>, guillemets, & et espaces insécables : texte brut, aucun HTML injecté, aucune clé en double", async () => {
    const long = "Soldes d'hiver ".repeat(40).trim();
    const dangerous = `<script>window.__t149=1</script><img src=x onerror="alert(1)"> "Soldes" & l'été\u00a0!`;
    const links = [link("c-empty", ""), link("c-long", long), link("c-danger", dangerous), link("c-nbsp", "Happy\u00a0hour\u202fdu soir")];
    actions.retirerEcran.mockResolvedValueOnce(refusal(links));
    const user = userEvent.setup();
    renderRemove();
    const alert = await removeOnce(user, 4);
    expect(shown(alert)).toEqual(expected(links));
    // Rien d'exécutable ni de balise ajoutée : seuls les quatre <a>.
    expect(alert.querySelectorAll("script, img")).toHaveLength(0);
    expect(alert.querySelectorAll("*")).toHaveLength(4);
    expect((window as unknown as Record<string, unknown>).__t149).toBeUndefined();
    // Espaces insécables gardées (jamais remplacées par des espaces ordinaires).
    expect(within(alert).getAllByRole("link")[3]!.textContent).toBe(label("Happy\u00a0hour\u202fdu soir"));
    expect(alert.textContent).toContain(MESSAGE);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("une seule campagne : un seul lien, vers la fiche du client (adresse encodée)", async () => {
    const weird = "client/../a b?c#d";
    actions.retirerEcran.mockResolvedValueOnce(refusal([link("c-1", "Soldes", weird)]));
    const user = userEvent.setup();
    renderRemove();
    const alert = await removeOnce(user, 1);
    expect(shown(alert)).toEqual([{ href: "/admin/clients/client%2F..%2Fa%20b%3Fc%23d", label: label("Soldes") }]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("liste vide ou absente : le message seul, aucun lien", async () => {
    actions.retirerEcran.mockResolvedValueOnce(refusal([])).mockResolvedValueOnce(refusal(undefined));
    const user = userEvent.setup();
    renderRemove();
    let alert = await removeOnce(user, 0);
    expect(alert).toHaveTextContent(MESSAGE);
    alert = await removeOnce(user, 0);
    expect(alert).toHaveTextContent(MESSAGE);
    expect(alert.querySelectorAll("a")).toHaveLength(0);
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe("T149 QA : réponses successives", () => {
  it("cinq campagnes du même nom puis trois : pas de lien en trop, chaque lien restant garde son élément (clé = campagne)", async () => {
    const five = ["c-1", "c-2", "c-3", "c-4", "c-5"].map((id) => link(id, "Soldes"));
    // Réponse suivante : c-1 et c-4 ne bloquent plus.
    const three = [five[1]!, five[2]!, five[4]!];
    actions.retirerEcran.mockResolvedValueOnce(refusal(five)).mockResolvedValueOnce(refusal(three));
    const user = userEvent.setup();
    renderRemove();
    let alert = await removeOnce(user, 5);
    const before = within(alert).getAllByRole("link");
    expect(shown(alert)).toEqual(expected(five));
    alert = await removeOnce(user, 3);
    const after = within(alert).getAllByRole("link");
    expect(shown(alert)).toEqual(expected(three));
    // Même campagne → même élément (React a suivi la clé) ; une clé par position ou par nom les confondrait.
    expect(after[0]).toBe(before[1]);
    expect(after[1]).toBe(before[2]);
    expect(after[2]).toBe(before[4]);
    expect(before[0]!.isConnected).toBe(false);
    expect(before[3]!.isConnected).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("refus avec liens puis refus sans lien (autre motif) : plus aucun lien", async () => {
    actions.retirerEcran
      .mockResolvedValueOnce(refusal([link("c-1", "Soldes"), link("c-2", "Soldes")]))
      .mockResolvedValueOnce({ status: "error", message: "Une tâche sur cet écran est en cours dans Xibo\u00a0: réessayez dans une minute." });
    const user = userEvent.setup();
    renderRemove();
    await removeOnce(user, 2);
    const alert = await removeOnce(user, 0);
    expect(alert).toHaveTextContent("réessayez dans une minute");
    expect(alert).not.toHaveTextContent("Soldes");
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe("T149 QA : même rendu dans le formulaire « changer de client »", () => {
  it("deux campagnes du même nom : deux liens distincts, sans clé en double", async () => {
    const links = [link("c-1", "Soldes"), link("c-2", "Soldes")];
    actions.attribuerEcran.mockResolvedValueOnce(refusal(links));
    const user = userEvent.setup();
    render(
      <AssignForm
        expected={{ screenId: "s", clientId: clientA, latestJobId: null }}
        screenName="Vitrine"
        defaultName=""
        clients={[{ id: "client-b", name: "Boulangerie Martin", restaurants: [{ id: "r-b", name: "Boulangerie Martin" }] }]}
        submitLabel="Changer de client"
      />,
    );
    await user.selectOptions(screen.getByRole("combobox"), "client-b");
    await user.type(screen.getByRole("textbox"), "Four");
    await user.click(screen.getByRole("button", { name: /Changer de client/ }));
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(within(alert).getAllByRole("link")).toHaveLength(2));
    expect(shown(alert)).toEqual(expected(links));
    expect(consoleError).not.toHaveBeenCalled();
  });
});
