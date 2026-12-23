// @vitest-environment jsdom
// QA T08b (tour 2) : corrections du tour 2 dans un navigateur simulé —
// saisie gardée après CHAQUE type de refus (durée, fin avant début, heure
// sautée, année hors bornes, date pas valide), puis correction et succès
// (champs = valeurs enregistrées), saisie refusée qui ne « déborde » pas sur
// un autre élément (même après un déplacement), refus puis « Annuler » ou
// page relue ; focus rendu à « Annuler » au clavier ; texte de confirmation
// pendant une publication en cours / en attente de l'écran.
// Les actions serveur sont simulées ; le « serveur » de ce fichier relit la
// liste comme le ferait Next après `revalidatePath`.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemsList, PublishBar, PUBLISHING_DISCARD_WARNING, type EditorItem } from "./editor";
import { DURATION_INVALID, SAVED, type EditorActionState } from "./editor-state";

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
const refused = (message: string): EditorActionState => ({ status: "error", message });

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

/** Page simulée : la liste affichée vient du « serveur » (`server.items`), relue après chaque action. */
const server = { items: [] as EditorItem[], refresh: (() => undefined) as () => void };
function Harness() {
  const [items, setItems] = useState(server.items);
  useEffect(() => {
    server.refresh = () => setItems([...server.items]);
  }, []);
  return <ItemsList screenId={SCREEN} espaceClientId={SPACE} items={items} />;
}

const MENU = item("i-a", "Menu du midi", {
  durationSeconds: 15,
  durationLabel: "15 s",
  periodLabel: "Du 01/07/2026 08:00 au 31/07/2026 20:00",
  fromValue: "2026-07-01T08:00",
  toValue: "2026-07-31T20:00",
});
const HAPPY = item("i-b", "Happy hour", { type: "video", durationLabel: "automatique (vidéo en entier)" });

const row = (name: string) => screen.getAllByTestId("element-ecran").find((r) => within(r).queryByRole("heading", { name }))!;
const fields = (name: string) => {
  const r = row(name);
  return {
    duree: within(r).getByLabelText("Durée d'affichage (en secondes)") as HTMLInputElement,
    debut: within(r).getByLabelText("À partir du") as HTMLInputElement,
    fin: within(r).getByLabelText("Jusqu'au") as HTMLInputElement,
    status: () => within(r).getAllByRole("status").at(-1)!,
    save: within(r).getByRole("button", { name: "Enregistrer" }),
  };
};
const valuesOf = (name: string) => {
  const x = fields(name);
  return { duree: x.duree.value, debut: x.debut.value, fin: x.fin.value };
};

async function fill(name: string, values: { duree?: string; debut?: string; fin?: string }) {
  const x = fields(name);
  if (values.duree !== undefined) fireEvent.change(x.duree, { target: { value: values.duree } });
  if (values.debut !== undefined) fireEvent.change(x.debut, { target: { value: values.debut } });
  if (values.fin !== undefined) fireEvent.change(x.fin, { target: { value: values.fin } });
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.reordonnerElements.mockResolvedValue(ok("Ordre enregistré."));
  server.items = [MENU, HAPPY];
});
afterEach(cleanup);

const REFUSALS: {
  cas: string;
  saisie: { duree: string; debut: string; fin: string };
  message: string;
  /** T08c : refus fait par le formulaire lui-même, avant tout envoi au serveur. */
  local?: true;
}[] = [
  {
    // « 1e3 » passe le contrôle du navigateur (nombre valide) ; depuis T08c le
    // formulaire le refuse lui-même (même message que le serveur), sans envoi.
    cas: "durée invalide (refusée par le formulaire)",
    saisie: { duree: "1e3", debut: "2026-08-01T09:00", fin: "2026-08-15T21:00" },
    message: DURATION_INVALID,
    local: true,
  },
  {
    cas: "fin avant le début",
    saisie: { duree: "20", debut: "2026-08-15T21:00", fin: "2026-08-01T09:00" },
    message: "La fin de la période d'affichage doit être après son début.",
  },
  {
    cas: "heure sautée (fin)",
    saisie: { duree: "20", debut: "2026-03-28T10:00", fin: "2026-03-29T02:15" },
    message:
      "Le 29/03/2026 à 02:15 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00) : choisissez 03:00 ou plus tard pour la fin de la période.",
  },
];

describe("QA T08b tour 2 — saisie gardée après chaque type de refus, puis correction", () => {
  for (const { cas, saisie, message, local } of REFUSALS) {
    it(`${cas} : la saisie reste, le message s'affiche ; correction → champs = valeurs enregistrées`, async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(within(row("Menu du midi")).getByText("Modifier la durée et la période"));

      if (!local) actions.modifierElement.mockResolvedValueOnce(refused(message));
      await fill("Menu du midi", saisie);
      await user.click(fields("Menu du midi").save);
      await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(message));
      expect(valuesOf("Menu du midi")).toEqual(saisie);
      if (local) {
        // Refus du formulaire : rien n'est envoyé au serveur.
        expect(actions.modifierElement).not.toHaveBeenCalled();
      } else {
        // Ce qui a été envoyé est bien la saisie.
        const fd = actions.modifierElement.mock.calls[0]![1] as FormData;
        expect({ duree: fd.get("duree"), debut: fd.get("debut"), fin: fd.get("fin") }).toEqual(saisie);
      }
      // La ligne de résumé, elle, montre toujours les valeurs enregistrées.
      expect(row("Menu du midi")).toHaveTextContent("Durée : 15 s");

      // Correction : le serveur enregistre, la page est relue.
      actions.modifierElement.mockImplementationOnce(async () => {
        server.items = [
          item("i-a", "Menu du midi", {
            durationSeconds: 25,
            durationLabel: "25 s",
            periodLabel: "Du 02/08/2026 09:00 au 16/08/2026 21:00",
            fromValue: "2026-08-02T09:00",
            toValue: "2026-08-16T21:00",
          }),
          HAPPY,
        ];
        server.refresh();
        return ok(SAVED);
      });
      await fill("Menu du midi", { duree: "25", debut: "2026-08-02T09:00", fin: "2026-08-16T21:00" });
      await user.click(fields("Menu du midi").save);
      await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(SAVED));
      expect(row("Menu du midi")).toHaveTextContent("Durée : 25 s");
      expect(valuesOf("Menu du midi")).toEqual({ duree: "25", debut: "2026-08-02T09:00", fin: "2026-08-16T21:00" });
      expect(fields("Menu du midi").status()).not.toHaveTextContent(message);
    });
  }

  for (const [cas, saisie] of [
    ["durée décimale", { duree: "2.5", debut: "2026-08-01T09:00", fin: "" }],
    ["durée au-delà de 24 h", { duree: "90000", debut: "2026-08-01T09:00", fin: "" }],
    ["durée nulle", { duree: "0", debut: "", fin: "2026-08-01T09:00" }],
    ["année après 2037", { duree: "", debut: "2026-08-01T09:00", fin: "2038-06-01T10:00" }],
    // T08c : champs bornés à partir du 01/01/2000 00:00 (faute de frappe « 0026 », 1970…).
    ["année avant 2000 (faute de frappe)", { duree: "20", debut: "0026-08-01T09:00", fin: "" }],
    ["année 1970", { duree: "20", debut: "1970-01-01T01:00", fin: "" }],
  ] as const) {
    it(`${cas} : bloqué par le contrôle du navigateur (rien n'est envoyé), la saisie reste`, async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await fill("Menu du midi", saisie);
      await user.click(fields("Menu du midi").save);
      await new Promise((r) => setTimeout(r, 30));
      expect(actions.modifierElement).not.toHaveBeenCalled();
      expect(valuesOf("Menu du midi")).toEqual(saisie);
    });
  }

  it("deux refus de suite avec des saisies différentes : c'est la DERNIÈRE saisie qui reste", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    // 1er refus : « 1e2 », refusé par le formulaire lui-même (T08c) ; 2e refus : par le serveur.
    actions.modifierElement.mockResolvedValueOnce(refused("La fin de la période d'affichage doit être après son début."));
    await fill("Menu du midi", { duree: "1e2" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(DURATION_INVALID));
    await fill("Menu du midi", { duree: "30", debut: "2026-09-10T10:00", fin: "2026-09-01T10:00" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent("doit être après son début"));
    expect(valuesOf("Menu du midi")).toEqual({ duree: "30", debut: "2026-09-10T10:00", fin: "2026-09-01T10:00" });
  });

  it("refus puis succès SANS changement côté serveur (valeurs identiques) : les champs reviennent aux valeurs enregistrées, pas à la saisie refusée", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    // Refus : « 1e1 », refusé par le formulaire lui-même (T08c), puis succès côté serveur.
    actions.modifierElement.mockImplementationOnce(async () => {
      server.refresh();
      return ok(SAVED);
    });
    await fill("Menu du midi", { duree: "1e1" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(DURATION_INVALID));
    // Le commerçant remet la valeur d'origine et enregistre.
    await fill("Menu du midi", { duree: "15" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(SAVED));
    expect(valuesOf("Menu du midi")).toEqual({ duree: "15", debut: "2026-07-01T08:00", fin: "2026-07-31T20:00" });
  });
});

describe("QA T08b tour 2 — la saisie refusée ne déborde pas sur un autre élément", () => {
  it("deux éléments, refus sur le premier : le second garde ses valeurs et n'affiche aucun message ; après un déplacement, chacun garde les siennes", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    actions.modifierElement.mockResolvedValueOnce(refused("La fin de la période d'affichage doit être après son début."));
    const saisie = { duree: "40", debut: "2026-12-24T18:00", fin: "2026-12-24T08:00" };
    await fill("Menu du midi", saisie);
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent("doit être après son début"));

    expect(valuesOf("Happy hour")).toEqual({ duree: "", debut: "", fin: "" });
    expect(fields("Happy hour").status()).toBeEmptyDOMElement();

    // Déplacement (Descendre « Menu du midi ») : l'ordre change, la saisie suit SON élément.
    actions.reordonnerElements.mockImplementationOnce(async () => {
      server.items = [HAPPY, MENU];
      server.refresh();
      return ok("Ordre enregistré.");
    });
    await user.click(screen.getByRole("button", { name: "Descendre « Menu du midi » d'une place" }));
    await waitFor(() => expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Happy hour", "Menu du midi"]));
    expect(valuesOf("Happy hour")).toEqual({ duree: "", debut: "", fin: "" });
    expect(fields("Happy hour").status()).toBeEmptyDOMElement();
    expect(valuesOf("Menu du midi")).toEqual(saisie);

    // Enregistrer « Happy hour » envoie bien SES valeurs (et son identifiant).
    actions.modifierElement.mockResolvedValueOnce(ok(SAVED));
    await user.click(fields("Happy hour").save);
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(2));
    const fd = actions.modifierElement.mock.calls[1]![1] as FormData;
    expect({ itemId: fd.get("itemId"), duree: fd.get("duree"), debut: fd.get("debut"), fin: fd.get("fin") }).toEqual({
      itemId: "i-b",
      duree: "",
      debut: "",
      fin: "",
    });
  });

  it("refus sur un élément, puis cet élément est retiré : l'élément restant n'hérite pas de la saisie", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    actions.modifierElement.mockResolvedValueOnce(refused(DURATION_INVALID));
    await fill("Menu du midi", { duree: "5e1", debut: "2026-05-01T10:00" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(DURATION_INVALID));
    actions.retirerElement.mockImplementationOnce(async () => {
      server.items = [HAPPY];
      server.refresh();
      return ok("« Menu du midi » a été retiré de la liste.");
    });
    await user.click(screen.getByRole("button", { name: "Retirer « Menu du midi » de l'écran" }));
    await waitFor(() => expect(screen.getAllByTestId("element-ecran")).toHaveLength(1));
    expect(valuesOf("Happy hour")).toEqual({ duree: "", debut: "", fin: "" });
    expect(fields("Happy hour").status()).toBeEmptyDOMElement();
  });
});

describe("QA T08b tour 2 — saisie refusée puis la liste change ailleurs", () => {
  it("refus, puis « Annuler » (même élément remis avec les valeurs publiées) : les champs montrent les valeurs remises, pas la saisie refusée", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    actions.modifierElement.mockResolvedValueOnce(refused(DURATION_INVALID));
    await fill("Menu du midi", { duree: "2e1", debut: "2026-08-01T09:00", fin: "2026-08-15T21:00" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(DURATION_INVALID));

    // « Annuler » : le serveur remet l'élément (MÊME identifiant) avec les valeurs publiées.
    const published = item("i-a", "Menu du midi", { durationSeconds: 8, durationLabel: "8 s" });
    await act(async () => {
      server.items = [published, HAPPY];
      server.refresh();
    });
    expect(row("Menu du midi")).toHaveTextContent("Durée : 8 s");
    expect(row("Menu du midi")).toHaveTextContent("Période : Tout le temps");
    // Les champs doivent dire la même chose que la ligne de résumé.
    await waitFor(() => expect(valuesOf("Menu du midi")).toEqual({ duree: "8", debut: "", fin: "" }));
  });
});

describe("QA T08b tour 2 — barre du bas", () => {
  it("« Non, garder mes modifications » au clavier (Entrée) : le focus revient sur « Annuler », et on peut recommencer", async () => {
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} />);
    screen.getByRole("button", { name: "Annuler" }).focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toHaveTextContent(/^Annuler la modification \?/);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName("Non, garder mes modifications");
    await user.keyboard("{Enter}");
    expect(document.activeElement).toHaveAccessibleName("Annuler");
    // Une deuxième fois (le drapeau interne ne reste pas « collé »).
    await user.keyboard("{Enter}");
    expect(document.activeElement).toHaveTextContent(/^Annuler la modification \?/);
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toHaveAccessibleName("Annuler");
    expect(actions.annulerModifications).not.toHaveBeenCalled();
  });

  it("« Oui, annuler » : le focus n'est pas renvoyé de force sur « Annuler » plus tard (ex. compteur retombé à 0)", async () => {
    actions.annulerModifications.mockResolvedValue(ok("Modifications annulées : la liste est revenue à la dernière publication."));
    const user = userEvent.setup();
    const { rerender } = render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    await user.click(screen.getByRole("button", { name: "Oui, annuler les modifications" }));
    await waitFor(() => expect(actions.annulerModifications).toHaveBeenCalledTimes(1));
    rerender(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={0} />);
    expect(screen.queryByRole("button", { name: "Annuler" })).toBeNull();
    expect(await screen.findByText(/Modifications annulées/)).toBeInTheDocument();
  });

  it("publication en cours, 1 modification : texte spécifique au singulier, sans « exactement »", async () => {
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} publishing />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    const question = screen.getByText(/^Annuler la modification \?/);
    expect(question).toHaveTextContent(`Annuler la modification\u00a0? ${PUBLISHING_DISCARD_WARNING}`, { normalizeWhitespace: false });
    expect(question).not.toHaveTextContent("exactement");
    expect(question).toHaveFocus();
  });

  it("la publication démarre pendant que la question est ouverte : le texte passe à l'avertissement (pas de promesse « exactement » périmée)", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={3} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/^Annuler les 3 modifications \?/)).toHaveTextContent("exactement");
    rerender(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={3} publishing />);
    const question = screen.getByText(/^Annuler les 3 modifications \?/);
    expect(question).toHaveTextContent(PUBLISHING_DISCARD_WARNING, { normalizeWhitespace: false });
    expect(question).not.toHaveTextContent("exactement");
  });

  it("publication en attente de l'écran (hors ligne, `publishing` faux) : texte habituel « exactement »", async () => {
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} publishing={false} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/^Annuler les 2 modifications \?/)).toHaveTextContent(
      "Annuler les 2 modifications ? La liste reviendra exactement à la dernière publication.",
    );
  });

  it("l'avertissement ne contient aucun jargon technique", () => {
    expect(PUBLISHING_DISCARD_WARNING).not.toMatch(/xibo|widget|playlist|layout|display|\/api\/|\b[45]\d\d\b|job|tâche/i);
  });
});
