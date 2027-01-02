// @vitest-environment jsdom
// T59 : sous une campagne, aucun ancien message pendant l'envoi d'une nouvelle
// action (même règle que la médiathèque, T58b). Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CampaignRowActions, RetryDeletion } from "./row-actions";

const actions = vi.hoisted(() => ({ mettreEnPause: vi.fn(), reprendre: vi.fn(), dupliquer: vi.fn(), supprimer: vi.fn() }));
vi.mock("./actions", () => actions);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const REFUSED = { status: "error", message: "Refusé." };
const ACCEPTED = { status: "ok", message: "Accepté." };
const messages = () => ["alert", "status"].flatMap((role) => screen.queryAllByRole(role).map((m) => [role, m.textContent]));
const click = (name: RegExp) => act(async () => screen.getByRole("button", { name }).click());
/** Réponse retenue jusqu'à l'appel de la fonction renvoyée. */
function held(mock: ReturnType<typeof vi.fn>) {
  let answer: (value: unknown) => void = () => undefined;
  mock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (value: unknown) => act(async () => answer(value));
}

it("pause refusée, puis copie, puis pause relancée : l'ancien refus ne réapparaît pas en attendant la réponse", async () => {
  render(<CampaignRowActions campaignId="c-1" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />);
  actions.mettreEnPause.mockResolvedValueOnce(REFUSED);
  await click(/^Pause/);
  expect(messages()).toEqual([["alert", "Refusé."]]);
  actions.dupliquer.mockResolvedValueOnce(ACCEPTED);
  await click(/^Dupliquer/);
  expect(messages()).toEqual([["status", "Accepté."]]);
  const answer = held(actions.mettreEnPause);
  await click(/^Pause/);
  expect(messages()).toEqual([]);
  await answer(ACCEPTED);
  expect(messages()).toEqual([["status", "Accepté."]]);
});

it("« Réessayer la suppression » relancé : l'ancien refus disparaît en attendant la réponse", async () => {
  render(<RetryDeletion campaignId="c-1" name="Promo" espaceClientId="espace-a" />);
  actions.supprimer.mockResolvedValueOnce(REFUSED);
  await click(/^Réessayer/);
  expect(messages()).toEqual([["alert", "Refusé."]]);
  const answer = held(actions.supprimer);
  await click(/^Réessayer/);
  expect(messages()).toEqual([]);
  await answer(REFUSED);
  expect(messages()).toEqual([["alert", "Refusé."]]);
});
