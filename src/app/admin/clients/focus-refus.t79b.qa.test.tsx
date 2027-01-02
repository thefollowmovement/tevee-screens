// @vitest-environment jsdom
// T79b QA, fiche d'un client : focus clavier après « Oui, désactiver » refusé,
// cas limites. Double clic, réponse qui arrive après la fermeture de la
// fenêtre, Échap pendant l'envoi, deux refus de suite, deux boutons sur la même
// page, « Annuler », erreurs imprévues qui ne sont pas des `Error`.
// Fenêtre modale simulée comme dans `focus-refus.t79b` (hors d'elle, rien ne
// prend le focus ; l'événement `close` arrive un peu après la fermeture).
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeactivateButton } from "./desactivation";
import { forgetNextResult, ResultMessage } from "./resultat";

function simulateBrowserDialog() {
  const proto = HTMLDialogElement.prototype;
  const saved = { showModal: proto.showModal, close: proto.close, focus: HTMLElement.prototype.focus };
  const opener = new WeakMap<HTMLDialogElement, Element | null>();
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    const modal = document.querySelector("dialog[data-modal]");
    if (modal && !modal.contains(this)) return;
    saved.focus.call(this, options);
  };
  proto.showModal = function showModal(this: HTMLDialogElement) {
    opener.set(this, document.activeElement);
    this.setAttribute("open", "");
    this.setAttribute("data-modal", "");
    this.querySelector("button")?.focus();
  };
  proto.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.removeAttribute("data-modal");
    const previous = opener.get(this);
    if (previous instanceof HTMLElement) previous.focus();
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
  return () => {
    proto.showModal = saved.showModal;
    proto.close = saved.close;
    HTMLElement.prototype.focus = saved.focus;
  };
}

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p>Erreur de la page</p> : this.props.children;
  }
}

let undo: (() => void) | undefined;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  undo = simulateBrowserDialog();
});
afterEach(() => {
  cleanup();
  undo?.();
  undo = undefined;
  forgetNextResult();
  vi.restoreAllMocks();
});

/** Action dont on choisit le moment de la réponse. */
function controlledAction() {
  const answers: (() => void)[] = [];
  const action = vi.fn(() => new Promise<void>((resolve) => answers.push(resolve)));
  return { action, answer: async (i = answers.length - 1) => act(async () => answers[i]!()) };
}
const refusal = (text = "Utilisateur introuvable.", key?: string) => (
  <ResultMessage key={key} role="alert" className="">
    {text}
  </ResultMessage>
);

describe("T79b QA — refus après « Oui, désactiver »", () => {
  it("double clic sur « Oui, désactiver » : une seule action, et le message prend le focus à la fermeture", async () => {
    const user = userEvent.setup();
    const { action, answer } = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        {message}
        <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.dblClick(screen.getByRole("button", { name: "Oui, désactiver" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    rerender(page(refusal()));
    await answer();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("la fenêtre se ferme avant que le message arrive : il prend le focus dès qu'il s'affiche", async () => {
    const user = userEvent.setup();
    const { action, answer } = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        {message}
        <DeactivateButton action={action} fields={{ clientId: "c-comptoir" }} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    await answer();
    await waitFor(() => expect(document.querySelector("dialog[open]")).toBeNull());
    rerender(page(refusal("Client introuvable.")));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
  });

  it("Échap pendant l'envoi (fenêtre fermée par le navigateur), puis le refus arrive : le message prend le focus", async () => {
    const user = userEvent.setup();
    const { action, answer } = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        {message}
        <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    // Échap : le navigateur ferme la fenêtre (le focus revient à « Désactiver », désactivé pendant l'envoi).
    act(() => document.querySelector<HTMLDialogElement>("dialog[open]")!.close());
    rerender(page(refusal()));
    await answer();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
  });

  it("deux refus de suite : le second message prend aussi le focus, après un geste sur le premier", async () => {
    const user = userEvent.setup();
    const { action, answer } = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        <a href="#retour">Tous les clients</a>
        {message}
        <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    rerender(page(refusal("Premier refus.", "1")));
    await answer(0);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
    // Geste : le premier message n'attrape plus rien.
    await user.click(screen.getByRole("link", { name: "Tous les clients" }));
    // Page recréée (comme après la redirection vers la fiche). Note : sans cela,
    // un `rerender` de Testing Library pendant un SECOND envoi du même bouton
    // laisse l'envoi « en cours » pour toujours (vu avec un simple <p>, sans
    // rapport avec T79b) ; à vérifier dans un vrai navigateur.
    cleanup();
    const again = render(page(refusal("Premier refus.", "1")));
    expect(screen.getByRole("alert")).not.toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    expect(screen.getByRole("button", { name: "Annuler" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    again.rerender(page(refusal("Second refus.", "2")));
    expect(screen.getByRole("alert", { hidden: true })).not.toHaveFocus();
    await answer(1);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
    expect(screen.getByRole("alert")).toHaveTextContent("Second refus.");
  });

  it("deux boutons « Désactiver » sur la page (deux utilisateurs), le second refusé : focus sur le message, pas sur le premier bouton", async () => {
    const user = userEvent.setup();
    const first = controlledAction();
    const second = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        {message}
        <DeactivateButton action={first.action} fields={{ userId: "u-lea" }} label="Désactiver" srLabelName="Léa" title="Désactiver Léa ?" text="Effet." />
        <DeactivateButton action={second.action} fields={{ userId: "u-tom" }} label="Désactiver" srLabelName="Tom" title="Désactiver Tom ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    const openers = screen.getAllByRole("button", { name: /^Désactiver/ });
    expect(openers).toHaveLength(2);
    await user.click(openers[1]!);
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    await waitFor(() => expect(second.action).toHaveBeenCalledTimes(1));
    rerender(page(refusal("Tom est introuvable.")));
    await second.answer();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
    expect(first.action).not.toHaveBeenCalled();
  });

  it("« Annuler » dans la fenêtre : rien n'est envoyé, un message affiché ensuite ne prend pas le focus", async () => {
    const user = userEvent.setup();
    const { action } = controlledAction();
    const page = (message: ReactNode) => (
      <div>
        {message}
        <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    await waitFor(() => expect(document.querySelector("dialog[open]")).toBeNull());
    rerender(page(refusal("Ancien message.")));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.getByRole("alert")).not.toHaveFocus();
    expect(action).not.toHaveBeenCalled();
  });
});

describe("T79b QA — erreurs imprévues qui ne sont pas des `Error`", () => {
  it.each([
    ["une chaîne", "réseau coupé"],
    ["undefined", undefined],
    ["null", null],
    ["un objet quelconque", { digest: "123" }],
    ["une Error dont la cause n'est pas une navigation", new Error("échec", { cause: new Error("dessous") })],
  ])("rejet avec %s : drapeau oublié, un message affiché ensuite ne prend pas le focus", async (_what, reason) => {
    const user = userEvent.setup();
    const action = () => Promise.reject(reason);
    const page = (shown: ReactNode) => (
      <div>
        {shown}
        <Boundary>
          <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
        </Boundary>
      </div>
    );
    const view = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    expect(await screen.findByText("Erreur de la page")).toBeInTheDocument();
    view.rerender(
      page(
        <ResultMessage role="status" className="">
          Client réactivé.
        </ResultMessage>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.getByRole("status")).not.toHaveFocus();
  });
});
