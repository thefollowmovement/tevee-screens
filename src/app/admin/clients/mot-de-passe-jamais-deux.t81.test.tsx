// @vitest-environment jsdom
// T81 — nouveau mot de passe d'un utilisateur dont l'encadré de création est
// encore affiché : l'ancien et le nouveau ne sont jamais dans la page ensemble,
// même un instant. Un observateur regarde la page après chaque modification,
// hors de `act` (qui enchaînerait tout et cacherait l'instant). Et le rendu
// sur le serveur n'écrit aucun avertissement.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewUserForm } from "./formulaires";
import { NewPasswordButton } from "./mot-de-passe";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute("open");
};

const FIRST = "premier-mot-de-passe";
const SECOND = "second-mot-de-passe";
const LEA = { id: "u-lea", name: "Léa", email: "lea@example.com" };
const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

afterEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup();
  vi.restoreAllMocks();
});

const page = (renew: () => Promise<never>) => (
  <>
    <NewPasswordButton action={renew} clientId="client-a" user={LEA} />
    <NewUserForm clientId="client-a" clientName="Le Comptoir" />
  </>
);

describe("T81 — ancien et nouveau mot de passe jamais ensemble", () => {
  it("à aucun instant la page ne contient les deux", async () => {
    const user = userEvent.setup();
    let answer!: (value: unknown) => void;
    const renew = vi.fn(() => new Promise<never>((resolve) => (answer = resolve as typeof answer)));
    render(page(renew));
    actions.creerUtilisateur.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: FIRST });
    await user.type(screen.getByLabelText("Nom"), LEA.name);
    await user.type(screen.getByLabelText("E-mail"), LEA.email);
    await user.click(screen.getByRole("button", { name: "Créer l'utilisateur" }));
    await screen.findByText(FIRST);
    await user.click(screen.getByRole("button", { name: /^Nouveau mot de passe initial/ }));
    await user.click(screen.getByRole("button", { name: "Oui, changer le mot de passe" }));
    await act(async () => {});
    expect(renew).toHaveBeenCalledTimes(1);

    const seen: string[] = [];
    const look = () => {
      const text = document.body.textContent ?? "";
      seen.push([FIRST, SECOND].filter((p) => text.includes(p)).join(" + "));
    };
    look();
    const observer = new MutationObserver(look);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    answer({ status: "created", name: LEA.name, email: LEA.email, initialPassword: SECOND });
    await vi.waitFor(() => expect(seen.at(-1)).toBe(SECOND));
    observer.disconnect();
    expect(seen[0]).toBe(FIRST);
    expect(seen).not.toContain(`${FIRST} + ${SECOND}`);
  });

  it("rendu sur le serveur : aucun avertissement", () => {
    const written = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    for (const fn of written) fn.mockImplementation(() => undefined);
    expect(renderToString(page(vi.fn()))).toContain("Nouveau mot de passe initial");
    for (const fn of written) expect(fn).not.toHaveBeenCalled();
  });
});
