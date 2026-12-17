// @vitest-environment jsdom
// T61 : sous une diffusion, l'ancien refus disparaît pendant la nouvelle
// demande (même règle que les campagnes, T59, et la médiathèque, T58b).
// Action serveur simulée, réponse retenue.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ExpressRowActions } from "./row-actions";

const annulerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion }));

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
beforeEach(() => annulerDiffusion.mockReset());
afterEach(cleanup);

const REFUSED = { status: "error", message: "Refusé." };
const ACCEPTED = { status: "ok", message: "Accepté." };
const messages = () => ["alert", "status"].flatMap((role) => screen.queryAllByRole(role).map((m) => [role, m.textContent]));
const click = (name: RegExp) => act(async () => screen.getByRole("button", { name }).click());
/** Réponse retenue jusqu'à l'appel de la fonction renvoyée. */
function held() {
  let answer: (value: unknown) => void = () => undefined;
  annulerDiffusion.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (value: unknown) => act(async () => answer(value));
}

it.each<[string, boolean, RegExp[]]>([
  ["« Arrêter »", false, [/^Arrêter/, /^Oui, arrêter/]],
  ["« Réessayer l'arrêt »", true, [/^Réessayer l'arrêt/]],
])("%s refusé puis relancé : l'ancien refus disparaît en attendant la réponse", async (_case, stopping, steps) => {
  render(<ExpressRowActions broadcastId="d-1" mediaName="Promo café" espaceClientId="espace-a" stopping={stopping} />);
  const send = async () => {
    for (const name of steps) await click(name);
  };
  annulerDiffusion.mockResolvedValueOnce(REFUSED);
  await send();
  expect(messages()).toEqual([["alert", "Refusé."]]);
  for (const reply of [REFUSED, ACCEPTED]) {
    const answer = held();
    await send();
    expect(messages()).toEqual([]);
    await answer(reply);
    expect(messages()).toEqual([[reply === REFUSED ? "alert" : "status", reply.message]]);
  }
});
