// @vitest-environment jsdom
// T26 : formulaire de modification d'une campagne en pause, dans un navigateur
// simulé — encadré « en pause », bouton « Enregistrer et diffuser » (vrai
// bouton, seulement en pause), demande transmise au serveur seulement par ce
// bouton, double clic sans double envoi, message honnête affiché. L'action
// serveur est simulée : on vérifie ce que le formulaire lui envoie.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import type { CampaignFormState } from "./campaign-state";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

const CHOICES: FormChoices = {
  media: [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }],
  screens: [{ id: "s-vitrine", name: "Vitrine" }],
};

const VALUES: FormValues = {
  name: "Copie de Promo",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: "",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};

const sent = (call = 0) => actions.enregistrerCampagne.mock.calls[call]![1] as FormData;
const idle: CampaignFormState = { status: "idle", message: null, errors: {} };

function editForm(paused: boolean, locale: "fr" | "en" = "fr") {
  return render(
    <CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={VALUES} choices={CHOICES} paused={paused} locale={locale} />,
  );
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

/** Texte exact, espace insécable comprise (la normalisation par défaut la change en espace ordinaire). */
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
describe("T26 — formulaire d'une campagne en pause", () => {
  it("en pause : encadré lisible (role=status) et vrai bouton « Enregistrer et diffuser » à côté de « Enregistrer »", () => {
    editForm(true);
    const note = screen.getByTestId("campagne-en-pause");
    expect(note).toHaveAttribute("role", "status");
    expect(note.textContent).toContain(fr["campaignForm.pausedNote"]);
    const save = screen.getByRole("button", { name: "Enregistrer la campagne" });
    const resume = screen.getByRole("button", { name: "Enregistrer et diffuser" });
    expect(resume.tagName).toBe("BUTTON");
    expect(resume).toHaveAttribute("type", "submit");
    expect(resume.className).toContain("min-h-11");
    expect(save.nextElementSibling).toBe(resume);
  });

  it("campagne active ou nouvelle : ni encadré ni bouton", () => {
    editForm(false);
    expect(screen.queryByTestId("campagne-en-pause")).toBeNull();
    expect(screen.queryByRole("button", { name: "Enregistrer et diffuser" })).toBeNull();
    cleanup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    expect(screen.queryByTestId("campagne-en-pause")).toBeNull();
    expect(screen.queryByRole("button", { name: "Enregistrer et diffuser" })).toBeNull();
  });

  it("« Enregistrer et diffuser » envoie la demande de diffusion ; « Enregistrer » ne l'envoie pas", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue(idle);
    editForm(true);
    await user.click(screen.getByRole("button", { name: "Enregistrer et diffuser" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    expect(sent(0).get("diffuser")).toBe("1");
    expect(sent(0).get("campaignId")).toBe("c-1");
    expect(sent(0).get("name")).toBe("Copie de Promo");

    await waitFor(() => expect(screen.getByRole("button", { name: "Enregistrer la campagne" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(2));
    expect(sent(1).get("diffuser")).toBeNull();
  });

  it("Entrée dans un champ : enregistrement simple, sans diffusion", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue(idle);
    editForm(true);
    await user.type(screen.getByLabelText("Nom de la campagne"), "{Enter}");
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    expect(sent(0).get("diffuser")).toBeNull();
  });

  it("double clic : un seul envoi, boutons désactivés, « Enregistrement… » sur le bouton cliqué", async () => {
    const user = userEvent.setup();
    // Envoi en attente, libéré à la fin (React attend la fin d'une action avant les suivantes).
    let finish: (value: CampaignFormState) => void = () => undefined;
    actions.enregistrerCampagne.mockReturnValue(new Promise<CampaignFormState>((resolve) => (finish = resolve)));
    editForm(true);
    await user.dblClick(screen.getByRole("button", { name: "Enregistrer et diffuser" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Enregistrement…" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Enregistrer la campagne" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Enregistrer et diffuser" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1);
    finish(idle);
    await waitFor(() => expect(screen.getByRole("button", { name: "Enregistrer et diffuser" })).toBeEnabled());
    expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1);
  });

  it("reprise refusée après l'enregistrement : le message honnête s'affiche, l'encadré reste", async () => {
    const user = userEvent.setup();
    const message = `${fr["campaignForm.savedButStillPaused"]} « Brouillon » n'est pas encore prêt.`;
    actions.enregistrerCampagne.mockResolvedValue({ status: "error", message, errors: {} } satisfies CampaignFormState);
    editForm(true);
    await user.click(screen.getByRole("button", { name: "Enregistrer et diffuser" }));
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(screen.getByTestId("campagne-en-pause")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enregistrer et diffuser" })).toBeEnabled();
  });

  it("en anglais : encadré et bouton traduits", () => {
    editForm(true, "en");
    expect(screen.getByTestId("campagne-en-pause")).toHaveTextContent(en["campaignForm.pausedNote"]);
    expect(screen.getByRole("button", { name: en["campaignForm.saveAndResume"] })).toBeInTheDocument();
    expect(screen.queryByText(fr["campaignForm.pausedNote"], EXACT)).toBeNull();
  });
});
