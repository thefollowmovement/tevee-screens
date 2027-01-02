// @vitest-environment jsdom
// T09c : formulaire « Nouvelle campagne / modifier » dans un navigateur simulé
// (Testing Library) — designs dans l'ordre (monter / descendre / retirer au
// clavier), écrans, quand, comment, phrase « En clair » mise à jour pendant la
// saisie, erreurs par champ et saisie conservée après un refus. L'action
// serveur est simulée : on vérifie ce que le formulaire lui envoie.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGES } from "@/server/campaigns/validate";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import { FORM_INVALID, type CampaignFormState } from "./campaign-state";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

const SPACE = "espace-a";

const CHOICES: FormChoices = {
  media: [
    { id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true },
    { id: "m-happy", name: "Happy hour", type: "video", thumbnailUrl: null, ready: true },
    { id: "m-brouillon", name: "Brouillon", type: "image", thumbnailUrl: null, ready: false },
  ],
  screens: [
    { id: "s-terrasse", name: "Terrasse" },
    { id: "s-vitrine", name: "Vitrine" },
  ],
};

const EMPTY: FormValues = {
  name: "",
  mediaIds: [],
  screenIds: [],
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};

/** Recherche au texte exact : espaces gardées telles quelles (l'insécable n'est pas changée en espace ordinaire). */
const EXACT_SPACES = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };

function sent(call = 0): FormData {
  return actions.enregistrerCampagne.mock.calls[call]![1] as FormData;
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("formulaire de campagne", () => {
  it("création : designs dans l'ordre, écrans, jours, plage, mode ; « En clair » suit la saisie ; envoi complet", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
    render(<CampaignForm espaceClientId={SPACE} initial={EMPTY} choices={CHOICES} />);
    const panel = screen.getByTestId("en-clair");
    // Sans horaires valides : une invite, pas de phrase.
    expect(panel).toHaveTextContent("Remplissez le formulaire");

    await user.type(screen.getByLabelText("Nom de la campagne"), "Happy hour du vendredi");
    // Médiathèque : seuls les designs prêts ont un bouton « Ajouter ».
    expect(screen.queryByRole("button", { name: "Ajouter « Brouillon » à la campagne" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Ajouter « Happy hour » à la campagne" }));
    await user.click(screen.getByRole("button", { name: "Ajouter « Menu du midi » à la campagne" }));
    let chosen = within(screen.getByRole("list", { name: "Designs choisis, dans l'ordre" })).getAllByTestId("design-choisi");
    expect(chosen.map((li) => li.textContent)).toEqual([expect.stringContaining("Happy hour"), expect.stringContaining("Menu du midi")]);

    // Monter au clavier : le focus reste sur le design déplacé.
    screen.getByRole("button", { name: "Monter « Menu du midi » d'une place" }).focus();
    await user.keyboard("{Enter}");
    chosen = within(screen.getByRole("list", { name: "Designs choisis, dans l'ordre" })).getAllByTestId("design-choisi");
    expect(chosen[0]).toHaveTextContent("Menu du midi");
    expect(screen.getByText("« Menu du midi » est maintenant en position 1 sur 2.")).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName("Descendre « Menu du midi » d'une place"));
    expect(screen.getByRole("button", { name: "Monter « Menu du midi » d'une place" })).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: "Vitrine" }));
    await user.click(screen.getByRole("radio", { name: "Certains jours" }));
    await user.click(screen.getByRole("checkbox", { name: "vendredi" }));
    await user.type(screen.getByLabelText("De (heure)"), "18:00");
    await user.type(screen.getByLabelText("À (heure)"), "20:00");
    await user.click(screen.getByRole("radio", { name: /Ajouter à la rotation/ }));
    expect(panel).toHaveTextContent(
      "Le vendredi de 18:00 à 20:00, à partir du jeudi 1er janvier 2037, sans date de fin, 2 designs sur Vitrine, avec le reste du contenu.",
    );

    // Date de fin : décocher « Sans date de fin » puis la saisir.
    await user.click(screen.getByRole("checkbox", { name: "Sans date de fin" }));
    await user.type(screen.getByLabelText("Jusqu'au"), "2037-03-27");
    expect(panel).toHaveTextContent("du jeudi 1er janvier 2037 au vendredi 27 mars 2037");

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = sent();
    expect(fd.get("espaceClientId")).toBe(SPACE);
    expect(fd.get("campaignId")).toBeNull();
    expect(fd.get("name")).toBe("Happy hour du vendredi");
    expect(fd.getAll("mediaIds")).toEqual(["m-menu", "m-happy"]);
    expect(fd.getAll("screenIds")).toEqual(["s-vitrine"]);
    expect(fd.get("frequency")).toBe("weekdays");
    expect(fd.getAll("weekdays")).toEqual(["5"]);
    expect(fd.get("allDay")).toBeNull();
    expect(fd.get("startTime")).toBe("18:00");
    expect(fd.get("endTime")).toBe("20:00");
    expect(fd.get("startDate")).toBe("2037-01-01");
    expect(fd.get("endDate")).toBe("2037-03-27");
    expect(fd.get("mode")).toBe("rotation");
  });

  it("refus : erreurs sous chaque champ, saisie conservée, champs signalés", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({
      status: "error",
      message: FORM_INVALID,
      errors: { mediaIds: MESSAGES.mediaMissing, screenIds: MESSAGES.screensMissing, endTime: MESSAGES.endTimeNotAfterStart },
    } satisfies CampaignFormState);
    render(<CampaignForm espaceClientId={SPACE} initial={EMPTY} choices={CHOICES} />);
    await user.type(screen.getByLabelText("Nom de la campagne"), "Brunch");
    await user.type(screen.getByLabelText("De (heure)"), "14:00");
    await user.type(screen.getByLabelText("À (heure)"), "10:00");
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-mediaIds")).toHaveTextContent(MESSAGES.mediaMissing);
    expect(screen.getByTestId("erreur-champ-screenIds")).toHaveTextContent(MESSAGES.screensMissing);
    const end = screen.getByLabelText("À (heure)");
    expect(end).toHaveAttribute("aria-invalid", "true");
    expect(end).toHaveAccessibleDescription(MESSAGES.endTimeNotAfterStart);
    // Saisie conservée.
    expect(screen.getByLabelText("Nom de la campagne")).toHaveValue("Brunch");
    expect(screen.getByLabelText("De (heure)")).toHaveValue("14:00");
    expect(end).toHaveValue("10:00");
  });

  it("modification : valeurs de la campagne, retrait d'un design, toute la journée, identifiant envoyé", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} });
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        choices={CHOICES}
        missingMedia={["m-disparu"]}
        initial={{
          ...EMPTY,
          name: "Soirée",
          mediaIds: ["m-happy", "m-disparu", "m-menu"],
          screenIds: ["s-terrasse"],
          frequency: "once",
          startTime: "18:00",
          endTime: "22:00",
          startDate: "2037-12-24",
          endDate: "2037-12-24",
        }}
      />,
    );
    expect(screen.getByTestId("en-clair")).toHaveTextContent("Une seule fois, le jeudi 24 décembre 2037 de 18:00 à 22:00, 3 designs sur Terrasse, à la place du contenu habituel.");
    expect(screen.getByText("Design supprimé de la médiathèque")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retirer « Design supprimé de la médiathèque » de la campagne" }));
    await user.click(screen.getByRole("checkbox", { name: "Toute la journée" }));
    expect(screen.queryByLabelText("Heure de début")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = sent();
    expect(fd.get("campaignId")).toBe("c-1");
    expect(fd.getAll("mediaIds")).toEqual(["m-happy", "m-menu"]);
    expect(fd.get("allDay")).toBe("1");
    expect(fd.get("startTime")).toBeNull();
    expect(fd.get("endDate")).toBe("2037-12-24");
  });

});

describe("aperçu de la semaine (T09d)", () => {
  const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour");

  it("suit la saisie : message neutre tant que c'est incomplet, puis les 7 jours ; cocher un jour change l'aperçu", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...EMPTY, frequency: "weekdays", startTime: "18:00", endTime: "20:00" }} choices={CHOICES} />);
    // Aucun jour coché : pas d'erreur, un message neutre.
    expect(screen.getByTestId("apercu-vide")).toHaveTextContent("L'aperçu s'affichera quand les dates et heures seront complètes.");
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "vendredi" }));
    // Premier créneau : vendredi 2 janvier 2037 (début le jeudi 1er) → semaine du lundi 29 décembre 2036.
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 29 décembre 2036");
    expect(screen.getByRole("list", { name: "Semaine du 29 décembre 2036" })).toBeInTheDocument();
    expect(days().map((li) => li.textContent)).toEqual([
      "lun. 29 déc.\u00a0: rien",
      "mar. 30 déc.\u00a0: rien",
      "mer. 31 déc.\u00a0: rien",
      "jeu. 1er janv.\u00a0: rien",
      "ven. 2 janv.\u00a0: 18:00 – 20:00",
      "sam. 3 janv.\u00a0: rien",
      "dim. 4 janv.\u00a0: rien",
    ]);

    await user.click(screen.getByRole("checkbox", { name: "samedi" }));
    expect(days()[5]!.textContent).toContain("sam. 3 janv.\u00a0: 18:00 – 20:00");

    // Semaine suivante : le lundi coché passe aussi.
    await user.click(screen.getByRole("checkbox", { name: "lundi" }));
    expect(days()[0]!.textContent).toContain("lun. 29 déc.\u00a0: rien");
    await user.click(screen.getByRole("button", { name: "Semaine suivante" }));
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 5 janvier 2037");
    expect(days()[0]!.textContent).toContain("lun. 5 janv.\u00a0: 18:00 – 20:00");
    await user.click(screen.getByRole("button", { name: "Semaine précédente" }));
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 29 décembre 2036");

    // Changer les heures met l'aperçu à jour aussitôt.
    await user.clear(screen.getByLabelText("À (heure)"));
    await user.type(screen.getByLabelText("À (heure)"), "21:30");
    expect(days()[4]!.textContent).toContain("ven. 2 janv.\u00a0: 18:00 – 21:30");
    // Heure incomplète : retour au message neutre.
    await user.clear(screen.getByLabelText("À (heure)"));
    expect(screen.getByTestId("apercu-vide")).toBeInTheDocument();
  });

  it("vrais boutons ≥ 44 px pour changer de semaine ; un changement de règle ramène à la semaine de départ", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...EMPTY, allDay: true }} choices={CHOICES} />);
    expect(days().map((li) => li.textContent)).toContain("jeu. 1er janv.\u00a0: toute la journée");
    const next = screen.getByRole("button", { name: "Semaine suivante" });
    expect(next).toHaveAttribute("type", "button");
    expect(next.className).toMatch(/min-h-11/);
    await user.click(next);
    await user.click(next);
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 12 janvier 2037");
    await user.click(screen.getByRole("checkbox", { name: "Toute la journée" }));
    await user.type(screen.getByLabelText("De (heure)"), "08:00");
    await user.type(screen.getByLabelText("À (heure)"), "09:00");
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 29 décembre 2036");
    expect(days()[3]!.textContent).toContain("jeu. 1er janv.\u00a0: 08:00 – 09:00");
  });

  it("création d'une campagne déjà passée : aperçu remplacé par un message clair, sans erreur", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...EMPTY, frequency: "once", startDate: "2001-01-05", startTime: "10:00", endTime: "11:00" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("apercu-vide")).toHaveTextContent("Cette campagne serait déjà terminée");
  });

  it("modification d'une campagne terminée : sa dernière semaine, signalée", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        initial={{ ...EMPTY, frequency: "once", startDate: "2001-01-05", endDate: "2001-01-05", startTime: "10:00", endTime: "11:00" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Semaine du 1er janvier 2001");
    expect(screen.getByText("Cette campagne est terminée\u00a0: voici sa dernière semaine de diffusion.", EXACT_SPACES)).toBeInTheDocument();
    expect(days()[4]!.textContent).toContain("ven. 5 janv.\u00a0: 10:00 – 11:00");
  });
});

describe("« Cette campagne serait déjà terminée… » (reprise T09a)", () => {
  it("affiché sous « Quand ? », relié aux dates et heures, même quand la date de fin est vide", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({
      status: "error",
      message: FORM_INVALID,
      errors: { endDate: MESSAGES.alreadyEnded },
    } satisfies CampaignFormState);
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...EMPTY, name: "Vieille promo", mediaIds: ["m-menu"], screenIds: ["s-vitrine"], frequency: "once", startTime: "10:00", endTime: "11:00" }}
        choices={CHOICES}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    const message = await screen.findByTestId("erreur-champ-quand");
    expect(message.textContent).toContain(MESSAGES.alreadyEnded);
    // Dans la section « Quand ? ».
    expect(within(screen.getByRole("region", { name: "4. Quand\u00a0?" })).getByTestId("erreur-champ-quand")).toBe(message);
    // Plus rattaché au seul champ de date de fin (vide ici).
    expect(screen.queryByTestId("erreur-champ-endDate")).toBeNull();
    const endDate = screen.getByLabelText("Jour de fin (vide : le même jour)");
    expect(endDate).toHaveValue("");
    expect(endDate).not.toHaveAttribute("aria-invalid");
    for (const label of ["Jour de début", "Heure de début", "Jour de fin (vide : le même jour)", "Heure de fin"]) {
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription(MESSAGES.alreadyEnded);
    }
  });

  it("une autre erreur de date de fin reste sous le champ", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({
      status: "error",
      message: FORM_INVALID,
      errors: { endDate: MESSAGES.endDateBeforeStart },
    } satisfies CampaignFormState);
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...EMPTY, frequency: "once", startTime: "10:00", endTime: "11:00" }} choices={CHOICES} />);
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByTestId("erreur-champ-endDate")).toHaveTextContent(MESSAGES.endDateBeforeStart);
    expect(screen.queryByTestId("erreur-champ-quand")).toBeNull();
    expect(screen.getByLabelText("Jour de fin (vide : le même jour)")).toHaveAccessibleDescription(MESSAGES.endDateBeforeStart);
  });
});
