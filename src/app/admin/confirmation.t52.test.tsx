// @vitest-environment jsdom
// T52 (tour 2) : la fenêtre de confirmation reste ouverte, boutons inactifs,
// jusqu'à la réponse du serveur ; un double clic n'envoie qu'une demande et
// n'atteint jamais le bouton placé derrière.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DeactivateButton } from "./clients/desactivation";
import { NewPasswordButton } from "./clients/mot-de-passe";
import { RemoveButton } from "./ecrans/formulaires";

const actions = vi.hoisted(() => ({
  attribuerEcran: vi.fn(),
  changerRestaurantEcran: vi.fn(),
  relancerPreparation: vi.fn(),
  retirerEcran: vi.fn(),
}));
vi.mock("./gestion-actions", () => actions);

const action = vi.fn<(...args: unknown[]) => Promise<never>>();
const behind = vi.fn();
let answer: (result?: unknown) => void;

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
  behind.mockReset();
  action.mockReset();
  const wait = () => new Promise<never>((resolve) => (answer = resolve as typeof answer));
  action.mockImplementation(wait);
  actions.retirerEcran.mockImplementation(action);
});
afterEach(cleanup);

const error = { status: "error", message: "Refusé." };
const CASES = [
  {
    what: "Nouveau mot de passe initial",
    element: <NewPasswordButton action={action} clientId="a" user={{ id: "u", name: "Léa", email: "lea@example.com" }} />,
    confirm: "Oui, changer le mot de passe",
    pending: "Changement…",
    result: error,
  },
  {
    what: "Désactiver",
    element: <DeactivateButton action={action} fields={{ userId: "u" }} label="Désactiver" title="Désactiver Léa ?" text="Effet." />,
    confirm: "Oui, désactiver",
    pending: "Désactivation…",
    result: undefined,
  },
  {
    what: "Retirer du client",
    element: <RemoveButton expected={{ screenId: "s", clientId: "a", latestJobId: null }} screenName="Vitrine" clientName="Le Comptoir" />,
    confirm: "Oui, retirer l'écran",
    pending: "Retrait…",
    result: error,
  },
] as const;

const show = (element: React.ReactElement) =>
  render(
    <>
      {element}
      <button type="button" onClick={behind}>
        Derrière
      </button>
    </>,
  );

describe.each(CASES)("T52 — fenêtre de confirmation : $what", ({ what, element, confirm, pending, result }) => {
  const opener = () => screen.getAllByRole("button")[0]!;
  const openIt = async (user: ReturnType<typeof userEvent.setup>) => {
    expect(opener()).toHaveTextContent(what);
    await user.click(opener());
    return screen.getByRole("dialog");
  };

  it("reste ouverte et inactive pendant l'envoi, annonce ce qui se passe, se ferme à la réponse", async () => {
    const user = userEvent.setup();
    show(element);
    const dialog = await openIt(user);
    expect(dialog.querySelector("[aria-live=polite]")).toBeEmptyDOMElement();
    await user.dblClick(within(dialog).getByRole("button", { name: confirm }));
    const sending = await within(dialog).findByRole("button", { name: pending });
    expect(dialog).toHaveAttribute("open");
    expect(sending).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Annuler" })).toBeDisabled();
    expect(dialog.querySelector("[aria-live=polite]")).toHaveTextContent(pending);
    answer(result);
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
    expect(action).toHaveBeenCalledTimes(1);
    expect(opener()).toBeEnabled();
    // Elle resservira.
    await user.click(opener());
    expect(within(dialog).getByRole("button", { name: confirm })).toBeEnabled();
  });

  it("fermée par Échap pendant l'envoi : rien ne peut repartir avant la réponse", async () => {
    const user = userEvent.setup();
    show(element);
    const dialog = (await openIt(user)) as HTMLDialogElement;
    await user.click(within(dialog).getByRole("button", { name: confirm }));
    await within(dialog).findByRole("button", { name: pending });
    dialog.close(); // ce que fait le navigateur sur Échap
    expect(opener()).toBeDisabled();
    await user.click(opener());
    expect(dialog).not.toHaveAttribute("open");
    answer(result);
    await waitFor(() => expect(opener()).toBeEnabled());
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([confirm, "Annuler"])("fenêtre fermée entre les deux clics sur « %s » : le second est ignoré, le clic suivant marche", async (name) => {
    const user = userEvent.setup();
    show(element);
    const dialog = await openIt(user);
    const button = within(dialog).getByRole("button", { name });
    fireEvent.mouseDown(button, { detail: 1 });
    fireEvent.click(button, { detail: 1 });
    if (name === confirm) {
      await within(dialog).findByRole("button", { name: pending });
      answer(result);
    }
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
    const other = screen.getByRole("button", { name: "Derrière" });
    fireEvent.mouseDown(other, { detail: 2 });
    fireEvent.click(other, { detail: 2 });
    expect(behind).not.toHaveBeenCalled();
    fireEvent.mouseDown(other, { detail: 1 });
    fireEvent.click(other, { detail: 1 });
    expect(behind).toHaveBeenCalledTimes(1);
  });
});
