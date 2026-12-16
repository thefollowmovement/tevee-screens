// @vitest-environment jsdom
// QA T58b : suites d'actions sur une carte de la médiathèque. On enregistre
// TOUT ce qui passe à l'écran (même un instant) : un lecteur d'écran lit aussi
// un ancien refus qui réapparaît brièvement.
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaActions } from "./media-actions";

const actions = vi.hoisted(() => ({ supprimerMedia: vi.fn(), reessayerEnvoi: vi.fn() }));
vi.mock("./actions", () => actions);

const error = (message: string, places?: string[]) => ({ status: "error", message, places });
const ok = (message: string) => ({ status: "ok", message });

type Answer = (value: unknown) => void;
/** Réponse du serveur retenue : rend la fonction qui la donne. */
function hold(fn: ReturnType<typeof vi.fn>): { answer: (value: unknown) => Promise<void> } {
  let resolve: Answer = () => undefined;
  fn.mockReturnValueOnce(new Promise((r) => (resolve = r)));
  return { answer: (value) => act(async () => resolve(value)) };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

type Props = Partial<Parameters<typeof MediaActions>[0]>;
const card = (id: string, name: string, props: Props = {}) => (
  <li key={id} data-testid={id}>
    <MediaActions mediaId={id} name={name} clientId="espace-a" canDelete retryUpload="Réessayer" retryDelete={false} {...props} />
  </li>
);
const cafe = (props: Props = {}) => card("cafe", "Café", props);
const messages = (id = "cafe") =>
  ["alert", "status"].flatMap((role) => within(screen.getByTestId(id)).queryAllByRole(role).map((m) => [role, m.textContent]));
const button = (id: string, name: RegExp) => within(screen.getByTestId(id)).getByRole("button", { name });
const click = (id: string, name: RegExp) => act(async () => button(id, name).click());
const resend = (id = "cafe") => click(id, /^(Réessayer|Try again)/);
async function remove(id = "cafe") {
  await click(id, /^(Supprimer|Delete)/);
  await click(id, /^(Oui, supprimer|Yes)/);
}
/** Tous les messages vus depuis l'appel, même remplacés aussitôt. */
function record(id = "cafe"): () => string[] {
  const seen: string[] = [];
  const observer = new MutationObserver((changes) => {
    for (const c of changes) {
      const parent = c.target instanceof Element ? c.target : c.target.parentElement;
      for (const node of [parent?.closest("[role]"), ...c.addedNodes, ...c.removedNodes]) {
        if (node instanceof Element && node.matches("[role]")) seen.push(`${node.getAttribute("role")} ${node.textContent}`);
      }
    }
  });
  observer.observe(screen.getByTestId(id), { childList: true, subtree: true, characterData: true });
  return () => seen;
}

describe("QA T58b : suites d'actions", () => {
  it.each([
    ["normal", false],
    ["strict", true],
  ])("refus → envoi → refus → envoi refusé → suppression : un seul message à la fois, jamais un ancien, rendu %s", async (_c, strict) => {
    render(strict ? <StrictMode>{cafe()}</StrictMode> : cafe());
    const steps = [
      ["d", error("Refus 1", ["Écran « Vitrine »"]), [["alert", "Refus 1Écran « Vitrine »"]]],
      ["u", ok("Envoi 1"), [["status", "Envoi 1"]]],
      ["d", error("Refus 2"), [["alert", "Refus 2"]]],
      ["u", error("Envoi refusé"), [["alert", "Envoi refusé"]]],
      ["d", ok("Suppression demandée"), [["status", "Suppression demandée"]]],
    ] as const;
    let previous = "";
    for (const [kind, answer, expected] of steps) {
      const { answer: give } = hold(kind === "d" ? actions.supprimerMedia : actions.reessayerEnvoi);
      const seen = record();
      await (kind === "d" ? remove() : resend());
      expect(messages(), `pendant ${answer.message}`).toEqual([]);
      await give(answer);
      expect(messages()).toEqual(expected);
      // Rien d'autre n'a traversé l'écran que le message quitté et le nouveau.
      expect(seen()).toContain(`${expected[0]![0]} ${expected[0]![1]}`);
      for (const text of seen()) expect([previous, `${expected[0]![0]} ${expected[0]![1]}`]).toContain(text);
      previous = `${expected[0]![0]} ${expected[0]![1]}`;
    }
  });

  it("même refus deux fois de suite : le message part puis revient (il est relu)", async () => {
    render(cafe());
    actions.supprimerMedia.mockResolvedValueOnce(error("Refus"));
    await remove();
    const { answer } = hold(actions.supprimerMedia);
    await remove();
    expect(messages()).toEqual([]);
    await answer(error("Refus"));
    expect(messages()).toEqual([["alert", "Refus"]]);
  });

  it("fenêtre fermée avec Échap pendant la suppression, puis « Réessayer » : le message de l'envoi gagne, quel que soit l'ordre des réponses", async () => {
    render(cafe());
    const first = hold(actions.supprimerMedia);
    await remove();
    within(screen.getByTestId("cafe")).getByRole("dialog").removeAttribute("open");
    const second = hold(actions.reessayerEnvoi);
    await resend();
    expect(messages()).toEqual([]);
    // React rend les deux résultats ensemble : rien d'ancien ni de faux entre-temps.
    await second.answer(ok("Envoi demandé"));
    expect(messages()).not.toContainEqual(["alert", "Refus en retard"]);
    await first.answer(error("Refus en retard"));
    expect(messages()).toEqual([["status", "Envoi demandé"]]);
  });

  it("double clic sur « Réessayer » : un seul envoi, un seul message", async () => {
    render(cafe());
    const { answer } = hold(actions.reessayerEnvoi);
    await resend();
    expect(button("cafe", /^Envoi/)).toBeDisabled();
    await click("cafe", /^Envoi/);
    await answer(ok("Envoi demandé"));
    expect(actions.reessayerEnvoi).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([["status", "Envoi demandé"]]);
  });

  it("annuler la fenêtre ne change pas le message affiché", async () => {
    actions.reessayerEnvoi.mockResolvedValueOnce(error("Envoi refusé"));
    render(cafe());
    await resend();
    await click("cafe", /^Supprimer/);
    await click("cafe", /^Annuler/);
    expect(messages()).toEqual([["alert", "Envoi refusé"]]);
    expect(actions.supprimerMedia).not.toHaveBeenCalled();
  });
});

describe("QA T58b : « Réessayer la suppression »", () => {
  it("après un envoi refusé, la fiche passe en échec de suppression : le message est celui de la nouvelle tentative", async () => {
    const { rerender } = render(cafe());
    actions.reessayerEnvoi.mockResolvedValueOnce(error("Envoi refusé"));
    await resend();
    rerender(cafe({ canDelete: false, retryUpload: null, retryDelete: true }));
    for (const [answer, role] of [[error("Toujours utilisé", ["Écran « Bar »"]), "alert"], [ok("Suppression demandée"), "status"]] as const) {
      const { answer: give } = hold(actions.supprimerMedia);
      await act(async () => fireEvent.click(button("cafe", /^Réessayer la suppression/)));
      expect(button("cafe", /^Réessayer la suppression/)).toBeDisabled();
      await act(async () => fireEvent.click(button("cafe", /^Réessayer la suppression/)));
      expect(messages()).toEqual([]);
      await give(answer);
      expect(messages()).toEqual([[role, `${answer.message}${"places" in answer ? (answer.places ?? []).join("") : ""}`]]);
    }
    expect(actions.supprimerMedia).toHaveBeenCalledTimes(2);
    // La fiche change encore d'état (rafraîchissement) : le message reste, seul.
    rerender(cafe());
    expect(messages()).toEqual([["status", "Suppression demandée"]]);
  });
});

describe("QA T58b : plusieurs visuels, page rafraîchie, anglais", () => {
  it("deux visuels du même nom, réponses croisées, ordre de la liste inversé pendant l'envoi", async () => {
    const two = (ids: string[]) => <ul>{ids.map((id) => card(id, "Promo"))}</ul>;
    const { rerender, unmount } = render(two(["a", "b"]));
    const a = hold(actions.supprimerMedia);
    await remove("a");
    const b = hold(actions.reessayerEnvoi);
    await resend("b");
    rerender(two(["b", "a"]));
    await b.answer(ok("Envoi de b"));
    expect(messages("a")).toEqual([]);
    await a.answer(error("Refus de a"));
    expect(messages("a")).toEqual([["alert", "Refus de a"]]);
    expect(messages("b")).toEqual([["status", "Envoi de b"]]);
    expect((actions.supprimerMedia.mock.calls[0]![1] as FormData).get("mediaId")).toBe("a");
    expect((actions.reessayerEnvoi.mock.calls[0]![1] as FormData).get("mediaId")).toBe("b");
    // Page rechargée : aucune fiche n'a gardé de message.
    unmount();
    render(two(["a", "b"]));
    expect([...messages("a"), ...messages("b")]).toEqual([]);
  });

  it("anglais : même règle", async () => {
    render(cafe({ locale: "en", retryUpload: "Try again" }));
    actions.supprimerMedia.mockResolvedValueOnce(error("This item is in use.", ["Screen “Bar”"]));
    actions.reessayerEnvoi.mockResolvedValueOnce(ok("New upload requested."));
    await remove();
    expect(messages()).toEqual([["alert", "This item is in use.Screen “Bar”"]]);
    await resend();
    expect(messages()).toEqual([["status", "New upload requested."]]);
  });
});
