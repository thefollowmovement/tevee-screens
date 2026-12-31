// @vitest-environment jsdom
// T08b : parties interactives de « Modifier un écran » dans un navigateur
// simulé (Testing Library) — monter / descendre au clavier, glisser-déposer,
// retrait, durée et période, ajout depuis la mini médiathèque, compteur,
// Annuler (avec confirmation) et Publier. Les actions serveur sont simulées :
// on vérifie ce que l'interface leur envoie et ce qu'elle affiche en retour.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, getDefaultNormalizer, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { ItemsList, MiniLibrary, pendingLabel, PublishBar, PUBLISHING_DISCARD_WARNING, type EditorItem, type MiniMedia } from "./editor";
import { PUBLISH_REQUESTED, SAVED, type EditorActionState } from "./editor-state";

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

const ITEMS = [item("i-a", "Menu du midi"), item("i-b", "Happy hour", { type: "video" }), item("i-c", "Croissants")];

/** Valeurs envoyées à l'action simulée (appel n° `call`). */
function sent(mock: ReturnType<typeof vi.fn>, call = 0): FormData {
  return mock.mock.calls[call]![1] as FormData;
}

const ok = (message: string): EditorActionState => ({ status: "ok", message });
/** Recherche au texte exact : espaces gardées telles quelles (l'insécable n'est pas changée en espace ordinaire). */
const EXACT_SPACES = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };

// Messages simulés des actions serveur (espace insécable avant « : »), pris dans le
// dictionnaire : le composant doit les afficher tels quels.
const NOT_READY_NOTE = fr["editScreen.notReady"];
const LIST_CHANGED = fr["editor.orderInvalid"];
const NO_SUCH_TIME =
  "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard pour le début de la période.";
const SCREEN_NOT_READY = fr["publication.screenNotReady"];

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.reordonnerElements.mockResolvedValue(ok("Ordre enregistré."));
});
afterEach(cleanup);

it("messages simulés pris dans le dictionnaire : insécable avant « : » (les vérifications « tel quel » la gardent)", () => {
  for (const message of [NOT_READY_NOTE, LIST_CHANGED, SCREEN_NOT_READY]) expect(message).toContain("\u00a0: ");
});

describe("liste de ce qui passe sur l'écran", () => {
  it("affiche les éléments dans l'ordre, avec type, durée, période ; état vide clair", () => {
    const { unmount } = render(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[
          item("i-a", "Menu du midi", { durationSeconds: 15, durationLabel: "15 s" }),
          item("i-b", "Happy hour", {
            type: "video",
            durationLabel: "automatique (vidéo en entier)",
            periodLabel: "Du 25/10/2026 02:30 (heure d'hiver) au 01/12/2026 00:00",
            notReadyNote: NOT_READY_NOTE,
          }),
        ]}
      />,
    );
    const rows = within(screen.getByRole("list", { name: "Ordre de passage" })).getAllByRole("listitem");
    expect(rows.map((r) => within(r).getByRole("heading", { level: 3 }).textContent)).toEqual(["Menu du midi", "Happy hour"]);
    expect(rows[0]!.textContent).toContain("Image · Durée\u00a0: 15 s");
    expect(rows[1]!.textContent).toContain("Vidéo · Durée\u00a0: automatique (vidéo en entier)");
    expect(rows[1]!.textContent).toContain("Période\u00a0: Du 25/10/2026 02:30 (heure d'hiver) au 01/12/2026 00:00");
    expect(rows[1]).toHaveTextContent("Pas encore prêt");
    // Note affichée telle quelle, insécable comprise (`toHaveTextContent` normalise les espaces).
    expect(rows[1]!.textContent).toContain(NOT_READY_NOTE);
    // Premier : ne peut pas monter ; dernier : ne peut pas descendre.
    expect(screen.getByRole("button", { name: "Monter « Menu du midi » d'une place" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Descendre « Happy hour » d'une place" })).toBeDisabled();
    unmount();

    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[]} />);
    expect(screen.getByText("Rien ne passe encore sur cet écran.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Ordre de passage" })).toBeNull();
  });

  it("au clavier : Descendre (Entrée) envoie la liste complète, annonce la position, garde le focus", async () => {
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    const down = screen.getByRole("button", { name: "Descendre « Menu du midi » d'une place" });
    down.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(actions.reordonnerElements).toHaveBeenCalledTimes(1));
    const fd = sent(actions.reordonnerElements);
    expect(fd.getAll("itemIds")).toEqual(["i-b", "i-a", "i-c"]);
    expect(fd.get("screenId")).toBe(SCREEN);
    expect(fd.get("espaceClientId")).toBe(SPACE);
    expect(await screen.findByText("« Menu du midi » est maintenant en position 2 sur 3.")).toHaveAttribute("role", "status");
    // Le focus reste sur le bouton de l'élément déplacé (pas perdu sur la page).
    expect(document.activeElement).toHaveAccessibleName("Descendre « Menu du midi » d'une place");
  });

  it("au clavier : Monter (Espace) ; arrivé en haut, le focus passe sur « Descendre »", async () => {
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    screen.getByRole("button", { name: "Monter « Happy hour » d'une place" }).focus();
    await user.keyboard(" ");
    await waitFor(() => expect(actions.reordonnerElements).toHaveBeenCalledTimes(1));
    expect(sent(actions.reordonnerElements).getAll("itemIds")).toEqual(["i-b", "i-a", "i-c"]);
    expect(await screen.findByText("« Happy hour » est maintenant en position 1 sur 3.")).toBeInTheDocument();
    expect(document.activeElement).toHaveAccessibleName("Descendre « Happy hour » d'une place");
  });

  it("refus du serveur (liste changée ailleurs) : message lisible", async () => {
    actions.reordonnerElements.mockResolvedValue({
      status: "error",
      message: LIST_CHANGED,
    });
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    await user.click(screen.getByRole("button", { name: "Monter « Croissants » d'une place" }));
    // Message du serveur affiché tel quel (texte exact, insécable comprise).
    expect(await screen.findByText(LIST_CHANGED, EXACT_SPACES)).toHaveAttribute("role", "status");
  });

  it("à la souris : glisser-déposer un élément sur un autre envoie le nouvel ordre", async () => {
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    const rows = screen.getAllByTestId("element-ecran");
    const handle = rows[0]!.querySelector('[draggable="true"]')!;
    const dataTransfer = { effectAllowed: "", setData: vi.fn() };
    fireEvent.dragStart(handle, { dataTransfer });
    fireEvent.dragOver(rows[2]!, { dataTransfer });
    fireEvent.drop(rows[2]!, { dataTransfer });
    await waitFor(() => expect(actions.reordonnerElements).toHaveBeenCalledTimes(1));
    expect(sent(actions.reordonnerElements).getAll("itemIds")).toEqual(["i-b", "i-c", "i-a"]);
  });

  it("Retirer : envoie l'élément, affiche le message du serveur", async () => {
    actions.retirerElement.mockResolvedValue(ok("« Happy hour » a été retiré de la liste."));
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={ITEMS} />);
    await user.click(screen.getByRole("button", { name: "Retirer « Happy hour » de l'écran" }));
    await waitFor(() => expect(actions.retirerElement).toHaveBeenCalledTimes(1));
    expect(sent(actions.retirerElement).get("itemId")).toBe("i-b");
    expect(sent(actions.retirerElement).get("espaceClientId")).toBe(SPACE);
    expect(await screen.findByText("« Happy hour » a été retiré de la liste.")).toBeInTheDocument();
  });

  it("durée et période : vrais champs étiquetés, valeurs envoyées, messages affichés (succès et refus)", async () => {
    actions.modifierElement
      .mockResolvedValueOnce(ok(SAVED))
      .mockResolvedValueOnce({
        status: "error",
        message: NO_SUCH_TIME,
      });
    const user = userEvent.setup();
    render(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[item("i-a", "Menu du midi", { durationSeconds: 15, fromValue: "2026-10-25T02:30" })]}
      />,
    );
    await user.click(screen.getByText("Modifier la durée et la période"));
    const duration = screen.getByLabelText("Durée d'affichage (en secondes)");
    expect(duration).toHaveValue(15);
    expect(duration).toHaveAccessibleDescription(/vidéo en entier, ou 10 secondes pour une image/);
    const from = screen.getByLabelText("À partir du");
    expect(from).toHaveValue("2026-10-25T02:30");
    await user.clear(duration);
    await user.type(duration, "20");
    fireEvent.change(screen.getByLabelText("Jusqu'au"), { target: { value: "2026-03-29T03:00" } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(1));
    const fd = sent(actions.modifierElement);
    // `version` : version de l'élément affichée (pour oublier une saisie refusée si l'élément change ailleurs).
    expect(Object.fromEntries([...fd].filter(([k]) => k !== "version"))).toEqual({
      itemId: "i-a",
      espaceClientId: SPACE,
      duree: "20",
      debut: "2026-10-25T02:30",
      fin: "2026-03-29T03:00",
    });
    expect(await screen.findByText(SAVED)).toHaveAttribute("role", "status");

    fireEvent.change(from, { target: { value: "2026-03-29T02:30" } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    // Message du serveur affiché tel quel (texte exact, insécable comprise).
    expect(await screen.findByText(NO_SUCH_TIME, EXACT_SPACES)).toHaveAttribute("role", "status");
    expect(sent(actions.modifierElement, 1).get("debut")).toBe("2026-03-29T02:30");
    // La saisie refusée reste dans les champs, pour être corrigée.
    expect(screen.getByLabelText("À partir du")).toHaveValue("2026-03-29T02:30");
    expect(screen.getByLabelText("Jusqu'au")).toHaveValue(sent(actions.modifierElement, 1).get("fin") as string);
  });
});

describe("saisie refusée puis élément relu", () => {
  it("relecture sans changement : la saisie reste ; « Annuler » qui remet les MÊMES valeurs (nouvelle version) : champs = serveur, refus effacé", async () => {
    actions.modifierElement.mockResolvedValue({ status: "error", message: "La durée doit être un nombre entier de secondes." });
    const user = userEvent.setup();
    const v1 = item("i-a", "Menu du midi", { durationSeconds: 15, durationLabel: "15 s", revision: "2026-11-24T10:00:00.000Z" });
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[v1]} />);
    await user.click(screen.getByText("Modifier la durée et la période"));
    const duration = screen.getByLabelText("Durée d'affichage (en secondes)");
    await user.clear(duration);
    await user.type(duration, "20");
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    expect(await screen.findByText("La durée doit être un nombre entier de secondes.")).toBeInTheDocument();
    expect(sent(actions.modifierElement).get("version")).toContain("2026-11-24T10:00:00.000Z");
    // Rafraîchissement automatique, élément inchangé : la saisie est gardée.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[{ ...v1 }]} />);
    expect(screen.getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(20);
    // « Annuler » réécrit l'élément avec les mêmes valeurs : nouvelle version.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[{ ...v1, revision: "2026-11-24T10:05:00.000Z" }]} />);
    await waitFor(() => expect(screen.getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(15));
    expect(screen.queryByText("La durée doit être un nombre entier de secondes.")).toBeNull();
  });
});

describe("mini médiathèque", () => {
  const MEDIA: MiniMedia[] = [
    { id: "m-1", name: "Menu du midi", type: "image", thumbnailUrl: "/api/medias/m-1/vignette", ready: true, stateLabel: "Prêt" },
    { id: "m-2", name: "Brouillon", type: "video", thumbnailUrl: null, ready: false, stateLabel: "Envoi vers les écrans…" },
  ];

  it("« Ajouter » pour un média prêt (ajout en fin de liste par le serveur) ; média pas prêt signalé, sans bouton", async () => {
    actions.ajouterMedia.mockResolvedValue(ok("« Menu du midi » a été ajouté à la fin de la liste."));
    const user = userEvent.setup();
    render(<MiniLibrary screenId={SCREEN} espaceClientId={SPACE} media={MEDIA} />);
    expect(screen.queryByRole("button", { name: "Ajouter « Brouillon » à l'écran" })).toBeNull();
    const rows = screen.getAllByTestId("mini-media");
    expect(rows[1]).toHaveTextContent("Envoi vers les écrans…");
    expect(rows[1]).toHaveTextContent("Non disponible");
    await user.click(screen.getByRole("button", { name: "Ajouter « Menu du midi » à l'écran" }));
    await waitFor(() => expect(actions.ajouterMedia).toHaveBeenCalledTimes(1));
    expect(Object.fromEntries(sent(actions.ajouterMedia))).toEqual({ screenId: SCREEN, mediaId: "m-1", espaceClientId: SPACE });
    expect(await screen.findByText("« Menu du midi » a été ajouté à la fin de la liste.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Importer un nouveau fichier dans la médiathèque" })).toHaveAttribute("href", "/mediatheque");
  });

  it("médiathèque vide : message", () => {
    render(<MiniLibrary screenId={SCREEN} espaceClientId={SPACE} media={[]} />);
    expect(screen.getByText("Votre médiathèque est vide.")).toBeInTheDocument();
  });
});

describe("barre du bas : compteur, Annuler, Publier", () => {
  it("compteur au singulier / pluriel ; rien à publier → pas de bouton Annuler", () => {
    expect(pendingLabel(0)).toBe("Aucune modification à publier");
    expect(pendingLabel(1)).toBe("1 modification pas encore publiée");
    expect(pendingLabel(3)).toBe("3 modifications pas encore publiées");
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={0} />);
    expect(screen.getByTestId("compteur-modifications")).toHaveTextContent("Aucune modification à publier");
    expect(screen.queryByRole("button", { name: "Annuler" })).toBeNull();
    expect(screen.getByRole("button", { name: "Publier sur l'écran" })).toBeInTheDocument();
  });

  it("Annuler demande une confirmation ; « Non » ne fait rien ; « Oui » annule et affiche le résultat", async () => {
    // Texte que renvoie la vraie action (`editor.discarded`), affiché tel quel par le composant.
    actions.annulerModifications.mockResolvedValue(ok(fr["editor.discarded"]));
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={3} />);
    expect(screen.getByTestId("compteur-modifications")).toHaveTextContent("3 modifications pas encore publiées");

    await user.click(screen.getByRole("button", { name: "Annuler" }));
    const question = screen.getByText(/Annuler les 3 modifications \? La liste reviendra exactement à la dernière publication\./);
    expect(document.activeElement).toBe(question);
    await user.click(screen.getByRole("button", { name: "Non, garder mes modifications" }));
    expect(screen.queryByText(/Annuler les 3 modifications/)).toBeNull();
    expect(actions.annulerModifications).not.toHaveBeenCalled();
    // Le focus revient sur « Annuler » (pas perdu en haut de page).
    expect(document.activeElement).toHaveAccessibleName("Annuler");

    await user.click(screen.getByRole("button", { name: "Annuler" }));
    await user.click(screen.getByRole("button", { name: "Oui, annuler les modifications" }));
    await waitFor(() => expect(actions.annulerModifications).toHaveBeenCalledTimes(1));
    const fd = sent(actions.annulerModifications);
    expect(fd.get("screenId")).toBe(SCREEN);
    expect(fd.get("espaceClientId")).toBe(SPACE);
    expect(actions.publierEcran).not.toHaveBeenCalled();
    // Le texte du dictionnaire a bien l'insécable : sinon la recherche exacte ne la vérifierait pas.
    expect(fr["editor.discarded"]).toContain("\u00a0: ");
    expect(await screen.findByText(fr["editor.discarded"], EXACT_SPACES)).toHaveAttribute("role", "status");
    // La confirmation est refermée.
    expect(screen.queryByRole("button", { name: "Oui, annuler les modifications" })).toBeNull();
  });

  it("Annuler pendant une publication en cours : la confirmation ne promet pas « exactement » et dit quoi faire", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} publishing />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    const question = screen.getByText(/^Annuler les 2 modifications \?/);
    expect(question.textContent).toContain(PUBLISHING_DISCARD_WARNING);
    expect(question).not.toHaveTextContent("exactement");
    expect(PUBLISHING_DISCARD_WARNING).toContain("Publiez de nouveau");
    // Publication terminée entre-temps : texte habituel.
    rerender(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} />);
    expect(screen.getByText(/^Annuler les 2 modifications \?/)).toHaveTextContent(
      "La liste reviendra exactement à la dernière publication.",
    );
  });

  it("Publier : demande envoyée, message de l'état réel (jamais « publié ») ; refus lisible affiché", async () => {
    actions.publierEcran.mockResolvedValueOnce(ok(PUBLISH_REQUESTED)).mockResolvedValueOnce({
      status: "error",
      message: SCREEN_NOT_READY,
    });
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} />);
    expect(screen.getByTestId("compteur-modifications")).toHaveTextContent("1 modification pas encore publiée");
    await user.click(screen.getByRole("button", { name: "Publier sur l'écran" }));
    await waitFor(() => expect(actions.publierEcran).toHaveBeenCalledTimes(1));
    expect(sent(actions.publierEcran).get("screenId")).toBe(SCREEN);
    expect(sent(actions.publierEcran).get("intention")).toBe("publier");
    expect(await screen.findByText(PUBLISH_REQUESTED, EXACT_SPACES)).toBeInTheDocument();
    expect(actions.annulerModifications).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Publier sur l'écran" }));
    // Message du serveur affiché tel quel (texte exact, insécable comprise).
    expect(await screen.findByText(SCREEN_NOT_READY, EXACT_SPACES)).toHaveAttribute("role", "status");
  });
});
