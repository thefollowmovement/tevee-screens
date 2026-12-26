// @vitest-environment jsdom
// T09e (réponse 4 de Mehdi) : case « Jusqu'à minuit » à côté de l'heure de fin.
// Cochée : 24:00 envoyé, champ d'heure de fin désactivé ; une campagne déjà à
// 24:00 se rouvre case cochée ; phrase « En clair » et aperçu justes.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const BASE: FormValues = {
  name: "Soirée",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "22:00",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "2037-01-31",
  mode: "replace",
};

const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour");

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
});
afterEach(cleanup);

describe("case « Jusqu'à minuit » (T09e)", () => {
  it("vraie case dans un label ≥ 44 px ; cochée : 24:00 envoyé, heure de fin désactivée, phrase et aperçu justes", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    const box = screen.getByRole("checkbox", { name: "Jusqu'à minuit" });
    expect(box).toHaveAttribute("type", "checkbox");
    expect(box).not.toBeChecked();
    const label = box.closest("label")!;
    expect(label.className).toMatch(/min-h-11/);
    const end = screen.getByLabelText("À (heure)");
    expect(end).toBeEnabled();

    await user.click(box);
    expect(box).toBeChecked();
    expect(end).toBeDisabled();
    expect(screen.getByTestId("en-clair")).toHaveTextContent("Tous les jours de 22:00 à minuit");
    expect(days()[3]!.textContent).toContain("jeu. 1er janv.\u00a0: 22:00 – minuit");

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.getAll("endTime")).toEqual(["24:00"]);
  });

  it("décocher remet l'heure saisie avant et réactive le champ", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, endTime: "23:30" }} choices={CHOICES} />);
    const box = screen.getByRole("checkbox", { name: "Jusqu'à minuit" });
    await user.click(box);
    await user.click(box);
    const end = screen.getByLabelText("À (heure)");
    expect(end).toBeEnabled();
    expect(end).toHaveValue("23:30");
    expect(days()[3]!.textContent).toContain("jeu. 1er janv.\u00a0: 22:00 – 23:30");
  });

  it("campagne déjà à 24:00 : rouverte case cochée, 24:00 renvoyé tel quel", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={{ ...BASE, endTime: "24:00" }} choices={CHOICES} />);
    expect(screen.getByRole("checkbox", { name: "Jusqu'à minuit" })).toBeChecked();
    expect(screen.getByLabelText("À (heure)")).toBeDisabled();
    expect(screen.getByTestId("en-clair")).toHaveTextContent("de 22:00 à minuit");
    await user.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.getAll("endTime")).toEqual(["24:00"]);
    expect(fd.get("campaignId")).toBe("c-1");
  });

  it("une seule fois sur plusieurs jours jusqu'à minuit : phrase « jusqu'à la fin du … »", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, frequency: "once", endDate: "2037-01-03", endTime: "" }}
        choices={CHOICES}
      />,
    );
    await user.click(screen.getByRole("checkbox", { name: "Jusqu'à minuit" }));
    expect(screen.getByTestId("en-clair")).toHaveTextContent("jusqu'à la fin du samedi 3 janvier 2037");
    expect(days()[5]!.textContent).toContain("sam. 3 janv.\u00a0: toute la journée");
  });
});
