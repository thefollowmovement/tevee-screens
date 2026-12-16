// @vitest-environment jsdom
// T57 : boutons qui changent ce qui se trouve sous le doigt (« Retirer »,
// « Ajouter », « Monter / Descendre », « Pause / Reprendre », « Réessayer la
// mise à jour », « Dupliquer »). Le second clic d'un double clic ne fait rien,
// où qu'il tombe ; un nouveau clic et le clavier (rang 0) agissent toujours.
// Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormValues } from "./campagnes/campaign-form";
import { CampaignRowActions } from "./campagnes/row-actions";
import { ItemsList, MiniLibrary, type EditorItem } from "./ecrans/[id]/editor";

const campaign = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
const editor = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  annulerModifications: vi.fn(),
  modifierElement: vi.fn(),
  publierEcran: vi.fn(),
  reordonnerElements: vi.fn(),
  retirerElement: vi.fn(),
}));
vi.mock("./campagnes/actions", () => campaign);
vi.mock("./ecrans/[id]/actions", () => editor);

beforeEach(() => {
  for (const fn of Object.values({ ...campaign, ...editor })) fn.mockReset().mockResolvedValue({ status: "ok", message: "Fait." });
});
/** Réponses en attente, données à la fin du test (React attend la fin de toutes les actions en cours). */
const answers: (() => void)[] = [];
const waiting = () => new Promise((resolve) => answers.push(() => resolve({ status: "ok", message: "Fait." })));
afterEach(async () => {
  await act(async () => answers.splice(0).forEach((answer) => answer()));
  cleanup();
});

/** Appui complet, au rang donné dans la série (2 = second clic d'un double clic, 0 = clavier), puis réponse du serveur. */
async function press(name: string | RegExp, detail: number) {
  const button = screen.getByRole("button", { name });
  await act(async () => {
    if (detail > 0) fireEvent.mouseDown(button, { detail });
    fireEvent.click(button, { detail });
  });
}

/** Réponse affichée, bouton de nouveau actif. */
const ready = (name: string | RegExp) => waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());

const item = (id: string): EditorItem => ({
  id,
  name: id,
  type: "image",
  thumbnailUrl: null,
  durationSeconds: 10,
  durationLabel: "10 s",
  periodLabel: "Tout le temps",
  fromValue: "",
  toValue: "",
  notReadyNote: null,
});

describe("T57 — liste de « Modifier l'écran »", () => {
  const removed = () => editor.retirerElement.mock.calls.map((call) => (call[1] as FormData).get("itemId"));

  it("« Retirer » : un double clic retire un élément, deux clics séparés en retirent deux, le clavier ne change pas", async () => {
    // Réponse en attente : la liste est déjà remontée d'un cran.
    editor.retirerElement.mockImplementation(waiting);
    render(<ItemsList screenId="e-1" espaceClientId="espace-a" items={["A", "B", "C", "D"].map(item)} />);
    await press(/^Retirer « A »/, 1);
    expect(screen.queryByRole("heading", { name: "A" })).toBeNull();
    await press(/^Retirer « B »/, 2);
    await press(/^Retirer « B »/, 3);
    expect(removed()).toEqual(["A"]);
    await press(/^Retirer « B »/, 1);
    expect(removed()).toEqual(["A", "B"]);
    await press(/^Retirer « C »/, 0);
    await press(/^Retirer « D »/, 0);
    expect(removed()).toEqual(["A", "B", "C", "D"]);
  });

  it("« Descendre » et « Monter » : le second clic, sur l'élément qui a pris la place, ne défait pas le déplacement", async () => {
    editor.reordonnerElements.mockImplementation(waiting);
    render(<ItemsList screenId="e-1" espaceClientId="espace-a" items={["A", "B", "C"].map(item)} />);
    const order = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    await press(/^Descendre « A »/, 1);
    await press(/^Descendre « B »/, 2);
    expect(order()).toEqual(["B", "A", "C"]);
    await press(/^Monter « C »/, 1);
    await press(/^Monter « A »/, 2);
    expect(order()).toEqual(["B", "C", "A"]);
    expect(editor.reordonnerElements).toHaveBeenCalledTimes(2);
    await press(/^Monter « A »/, 0);
    expect(order()).toEqual(["B", "A", "C"]);
  });

  it("« Ajouter » : un double clic ajoute une fois, même si la réponse est arrivée entre les deux", async () => {
    const media = { id: "m-1", name: "Menu", type: "image", thumbnailUrl: null, ready: true, stateLabel: "Prêt" } as const;
    render(<MiniLibrary screenId="e-1" espaceClientId="espace-a" media={[media]} />);
    for (const [detail, calls] of [[1, 1], [2, 1], [1, 2], [0, 3]] as const) {
      await ready(/^Ajouter « Menu »/);
      await press(/^Ajouter « Menu »/, detail);
      expect(editor.ajouterMedia).toHaveBeenCalledTimes(calls);
    }
  });
});

describe("T57 — formulaire de campagne", () => {
  const initial: FormValues = {
    name: "",
    mediaIds: ["A", "B", "C", "D"],
    screenIds: [],
    frequency: "daily",
    weekdays: [],
    allDay: true,
    startTime: "",
    endTime: "",
    startDate: "2037-01-01",
    endDate: "",
    mode: "replace",
  };
  const media = ["A", "B", "C", "D", "E", "F", "G"].map((id) => ({ id, name: id, type: "image" as const, thumbnailUrl: null, ready: true }));
  const chosen = () => [...document.querySelectorAll<HTMLInputElement>("input[name=mediaIds]")].map((input) => input.value).join("");
  beforeEach(() => {
    render(<CampaignForm espaceClientId="espace-a" initial={initial} choices={{ media, screens: [] }} />);
  });

  it.each([
    ["Retirer", /^Retirer « A »/, /^Retirer « B »/, "BCD", "CD"],
    ["Ajouter", /^Ajouter « E »/, /^Ajouter « F »/, "ABCDE", "ABCDEF"],
    ["Descendre", /^Descendre « A »/, /^Descendre « B »/, "BACD", "ABCD"],
    ["Monter", /^Monter « D »/, /^Monter « C »/, "ABDC", "ABCD"],
  ])("« %s » : le second clic d'un double clic ne fait rien ; un clic séparé ou le clavier agit", async (_what, first, next, once, twice) => {
    await press(first, 1);
    await press(next, 2);
    expect(chosen()).toBe(once);
    await press(next, 1);
    expect(chosen()).toBe(twice);
  });

  it("au clavier, deux « Retirer » de suite retirent deux designs", async () => {
    await press(/^Retirer « A »/, 0);
    await press(/^Retirer « B »/, 0);
    expect(chosen()).toBe("CD");
  });
});

describe("T57 — ligne de « Campagnes »", () => {
  const row = (paused: boolean, retry = false) => (
    <CampaignRowActions campaignId="c-1" name="Promo" espaceClientId="espace-a" paused={paused} retry={retry} />
  );

  it.each([
    ["Pause", "Reprendre", false, campaign.mettreEnPause, campaign.reprendre],
    ["Reprendre", "Pause", true, campaign.reprendre, campaign.mettreEnPause],
  ] as const)("« %s » : réponse arrivée entre les deux clics, le second ne lance pas l'action inverse ; un vrai clic, si", async (name, other, paused, wanted, inverse) => {
    const { rerender } = render(row(paused));
    await press(`${name} « Promo »`, 1);
    expect(wanted).toHaveBeenCalledTimes(1);
    rerender(row(!paused));
    await ready(`${other} « Promo »`);
    await press(`${other} « Promo »`, 2);
    expect(inverse).not.toHaveBeenCalled();
    await press(`${other} « Promo »`, 1);
    expect(inverse).toHaveBeenCalledTimes(1);
    rerender(row(paused));
    await ready(`${name} « Promo »`);
    await press(`${name} « Promo »`, 0);
    expect([wanted.mock.calls.length, inverse.mock.calls.length]).toEqual([2, 1]);
  });

  it("« Réessayer la mise à jour » disparu avec la réponse : le second clic ne met pas la campagne en pause", async () => {
    const { rerender } = render(row(false, true));
    await press(/^Réessayer la mise à jour/, 1);
    expect(campaign.reprendre).toHaveBeenCalledTimes(1);
    rerender(row(false));
    await press("Pause « Promo »", 2);
    expect(campaign.mettreEnPause).not.toHaveBeenCalled();
  });

  it("« Dupliquer » : un double clic fait une seule copie", async () => {
    render(row(false));
    for (const [detail, calls] of [[1, 1], [2, 1], [1, 2], [0, 3]] as const) {
      await ready("Dupliquer « Promo »");
      await press("Dupliquer « Promo »", detail);
      expect(campaign.dupliquer).toHaveBeenCalledTimes(calls);
    }
  });
});
