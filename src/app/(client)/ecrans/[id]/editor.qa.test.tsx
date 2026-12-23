// @vitest-environment jsdom
// QA T08b (tour 1) : cas limites des parties interactives de « Modifier un
// écran » (navigateur simulé) — refus du serveur qui remet l'ordre affiché,
// glisser-déposer sur soi-même, focus après un retrait, double clic sur
// Publier, confirmation d'Annuler au clavier et quand le compteur retombe à
// zéro, champs remis à jour après « Annuler », toutes les commandes nommées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, getDefaultNormalizer, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemsList, PublishBar, type EditorItem } from "./editor";
import { PUBLISH_REQUESTED, type EditorActionState } from "./editor-state";

const actions = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  modifierElement: vi.fn(),
  retirerElement: vi.fn(),
  reordonnerElements: vi.fn(),
  annulerModifications: vi.fn(),
  publierEcran: vi.fn(),
}));
vi.mock("./actions", () => actions);

const SPACE = "espace-a";
const SCREEN = "ecran-1";
const ok = (message: string): EditorActionState => ({ status: "ok", message });

function item(id: string, name: string, extra: Partial<EditorItem> = {}): EditorItem {
  return {
    id,
    name,
    type: "image",
    thumbnailUrl: null,
    durationSeconds: null,
    durationLabel: "automatique (10 s)",
    periodLabel: "Tout le temps",
    fromValue: "",
    toValue: "",
    notReadyNote: null,
    ...extra,
  };
}
const ITEMS = [item("i-a", "Menu du midi"), item("i-b", "Happy hour"), item("i-c", "Croissants")];
const order = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("QA T08b — liste", () => {
  it("refus du serveur au réordonnancement : l'ordre affiché revient à l'ordre enregistré", async () => {
    actions.reordonnerElements.mockResolvedValue({ status: "error", message: "La liste a changé entre-temps : rechargez la page puis recommencez." });
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    await user.click(screen.getByRole("button", { name: "Descendre « Menu du midi » d'une place" }));
    expect(await screen.findByText(/La liste a changé entre-temps/)).toBeInTheDocument();
    await waitFor(() => expect(order()).toEqual(["Menu du midi", "Happy hour", "Croissants"]));
  });

  it("glisser-déposer sur lui-même, ou dépôt sans glisser : aucun envoi", async () => {
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    const rows = screen.getAllByTestId("element-ecran");
    const handle = rows[1]!.querySelector('[draggable="true"]')!;
    const dataTransfer = { effectAllowed: "", setData: vi.fn() };
    fireEvent.dragStart(handle, { dataTransfer });
    fireEvent.drop(rows[1]!, { dataTransfer });
    fireEvent.drop(rows[2]!, { dataTransfer }); // le glisser précédent est terminé
    await new Promise((r) => setTimeout(r, 20));
    expect(actions.reordonnerElements).not.toHaveBeenCalled();
  });

  it("Retirer : le focus va sur le titre de la liste (pas perdu en haut de page)", async () => {
    actions.retirerElement.mockResolvedValue(ok("« Happy hour » a été retiré de la liste."));
    const user = userEvent.setup();
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    await user.click(screen.getByRole("button", { name: "Retirer « Happy hour » de l'écran" }));
    await waitFor(() => expect(actions.retirerElement).toHaveBeenCalledTimes(1));
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[ITEMS[0]!, ITEMS[2]!]} />);
    await waitFor(() => expect(document.activeElement).toHaveTextContent("Ce qui passe sur cet écran"));
  });

  it("chaque commande est un vrai bouton / lien / champ avec un nom accessible ; la poignée de glisser est cachée aux lecteurs d'écran", () => {
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    for (const b of screen.getAllByRole("button")) expect(b).toHaveAccessibleName();
    for (const row of screen.getAllByTestId("element-ecran")) {
      expect(row.querySelector('[draggable="true"]')).toHaveAttribute("aria-hidden", "true");
      expect(within(row).getByLabelText("Durée d'affichage (en secondes)")).toBeInTheDocument();
      expect(within(row).getByLabelText("À partir du")).toHaveAttribute("type", "datetime-local");
      expect(within(row).getByLabelText("Jusqu'au")).toHaveAttribute("type", "datetime-local");
    }
    // Identifiants des champs uniques sur la page (un label = un champ).
    const idsOnPage = [...document.querySelectorAll("[id]")].map((e) => e.id);
    expect(new Set(idsOnPage).size).toBe(idsOnPage.length);
  });

  it("au clavier seul : Tab atteint Monter / Descendre / Retirer puis les réglages de chaque élément, dans l'ordre", async () => {
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS.slice(0, 2)} />);
    const names: string[] = [];
    // jsdom ne cache pas le contenu d'un <details> fermé : on ne garde que les boutons et les résumés.
    for (let i = 0; i < 20; i++) {
      await user.tab();
      const el = document.activeElement as HTMLElement;
      if ((el.tagName === "BUTTON" || el.tagName === "SUMMARY") && !el.closest("details:not([open]) > form")) names.push(el.getAttribute("aria-label") ?? el.textContent ?? "");
    }
    expect(names.slice(0, 6)).toEqual([
      // Premier élément : « Monter » désactivé, donc sauté.
      "Descendre « Menu du midi » d'une place",
      "Retirer « Menu du midi » de l'écran",
      "Modifier la durée et la période",
      "Monter « Happy hour » d'une place",
      // Dernier : « Descendre » désactivé.
      "Retirer « Happy hour » de l'écran",
      "Modifier la durée et la période",
    ]);
  });

  it("après « Annuler » (le serveur renvoie les anciennes valeurs pour le même élément), les champs affichent les valeurs remises", async () => {
    actions.modifierElement.mockResolvedValue(ok("Enregistré. Pensez à publier pour mettre l'écran à jour."));
    const user = userEvent.setup();
    const before = item("i-a", "Menu du midi", { durationSeconds: 15, durationLabel: "15 s" });
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[before]} />);
    await user.click(screen.getByText("Modifier la durée et la période"));
    const duration = screen.getByLabelText("Durée d'affichage (en secondes)");
    await user.clear(duration);
    await user.type(duration, "99");
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(1));
    // Le serveur a enregistré 99 (nouvelle page).
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[{ ...before, durationSeconds: 99, durationLabel: "99 s" }]} />);
    await waitFor(() => expect(screen.getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(99));
    // « Annuler » : retour à 15 s pour le même élément.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[before]} />);
    expect(screen.getAllByTestId("element-ecran")[0]).toHaveTextContent("Durée : 15 s");
    await waitFor(() => expect(screen.getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(15));
  });
});

describe("QA T08b — saisie refusée", () => {
  it("réglages refusés (heure sautée) : les valeurs saisies restent dans les champs pour être corrigées", async () => {
    actions.modifierElement.mockResolvedValue({
      status: "error",
      message: "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00) : choisissez 03:00 ou plus tard.",
    });
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi", { durationSeconds: 15, durationLabel: "15 s" })]} />);
    await user.click(screen.getByText("Modifier la durée et la période"));
    const duration = screen.getByLabelText("Durée d'affichage (en secondes)");
    await user.clear(duration);
    await user.type(duration, "20");
    fireEvent.change(screen.getByLabelText("À partir du"), { target: { value: "2026-03-29T02:30" } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    expect(await screen.findByText(/n'existe pas à Paris/)).toBeInTheDocument();
    expect(screen.getByLabelText("À partir du")).toHaveValue("2026-03-29T02:30");
    expect(screen.getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(20);
  });
});

describe("QA T08b — barre du bas", () => {
  it("double clic sur Publier : une seule demande partie, bouton désactivé et libellé « Envoi de la demande… » pendant l'envoi", async () => {
    let release!: (v: EditorActionState) => void;
    actions.publierEcran.mockImplementation(() => new Promise<EditorActionState>((r) => (release = r)));
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} />);
    const button = screen.getByRole("button", { name: "Publier sur l'écran" });
    await user.dblClick(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Envoi de la demande…" })).toBeDisabled());
    await user.click(screen.getByRole("button", { name: "Envoi de la demande…" }));
    expect(actions.publierEcran).toHaveBeenCalledTimes(1);
    // L'« Annuler » est aussi bloqué pendant l'envoi.
    expect(screen.getByRole("button", { name: "Annuler" })).toBeDisabled();
    await act(async () => release(ok(PUBLISH_REQUESTED)));
    expect(await screen.findByText(PUBLISH_REQUESTED, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeInTheDocument();
    // Jamais de faux « c'est publié ».
    expect(screen.queryByText(/^Publié/)).toBeNull();
  });

  it("Annuler entièrement au clavier : Entrée ouvre la question (focus dessus), Tab → « Oui », Entrée envoie l'annulation", async () => {
    actions.annulerModifications.mockResolvedValue(ok("Modifications annulées : la liste est revenue à la dernière publication."));
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} />);
    screen.getByRole("button", { name: "Annuler" }).focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toHaveTextContent("Annuler la modification ? La liste reviendra exactement à la dernière publication.");
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName("Oui, annuler les modifications");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(actions.annulerModifications).toHaveBeenCalledTimes(1));
    expect(actions.publierEcran).not.toHaveBeenCalled();
  });

  it("la question de confirmation se referme si plus rien n'est à annuler (page rafraîchie entre-temps)", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByRole("button", { name: "Oui, annuler les modifications" })).toBeInTheDocument();
    rerender(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={0} />);
    expect(screen.queryByRole("button", { name: "Oui, annuler les modifications" })).toBeNull();
    expect(screen.getByTestId("compteur-modifications")).toHaveTextContent("Aucune modification à publier");
  });

  it("erreur inattendue du serveur à la publication : le message affiché ne dit jamais « publié »", async () => {
    actions.publierEcran.mockResolvedValue({ status: "error", message: "Cet élément est introuvable : il a peut-être été modifié ailleurs entre-temps. Rechargez la page." });
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} />);
    await user.click(screen.getByRole("button", { name: "Publier sur l'écran" }));
    expect(await screen.findByText(/introuvable/)).toHaveAttribute("role", "status");
    expect(screen.getByTestId("compteur-modifications")).toHaveTextContent("1 modification pas encore publiée");
  });
});
