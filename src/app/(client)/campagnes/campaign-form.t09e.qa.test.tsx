// @vitest-environment jsdom
// QA T09e (réponse 4 de Mehdi) : case « Jusqu'à minuit », cas limites.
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
  startTime: "23:30",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "2037-01-31",
  mode: "replace",
};

const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour");
const box = () => screen.getByRole("checkbox", { name: "Jusqu'à minuit" });
const sent = async () => {
  await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
  return actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
};

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
});
afterEach(cleanup);

describe("QA T09e — « Jusqu'à minuit »", () => {
  it("début 23:30 + case cochée : phrase et aperçu « 23:30 – minuit », 24:00 envoyé une seule fois", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    await user.click(box());
    expect(screen.getByTestId("en-clair")).toHaveTextContent("de 23:30 à minuit");
    expect(days()[3]!.textContent).toContain("jeu. 1er janv.\u00a0: 23:30 – minuit");
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    const fd = await sent();
    expect(fd.getAll("endTime")).toEqual(["24:00"]);
    expect(fd.get("startTime")).toBe("23:30");
  });

  it("heure saisie au clavier, cochée puis décochée : l'heure saisie revient et c'est elle qui part", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, startTime: "20:00" }} choices={CHOICES} />);
    const end = screen.getByLabelText("À (heure)");
    await user.type(end, "22:15");
    expect(end).toHaveValue("22:15");
    await user.click(box());
    expect(end).toBeDisabled();
    expect(end).toHaveValue("");
    await user.click(box());
    expect(end).toBeEnabled();
    expect(end).toHaveValue("22:15");
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    const fd = await sent();
    expect(fd.getAll("endTime")).toEqual(["22:15"]);
  });

  it("case cochée sans heure saisie avant, puis décochée : champ vide et réactivé", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    await user.click(box());
    await user.click(box());
    expect(screen.getByLabelText("À (heure)")).toBeEnabled();
    expect(screen.getByLabelText("À (heure)")).toHaveValue("");
  });

  it("campagne rouverte à 24:00 puis décochée : champ vide et réactivé (pas de « 24:00 » impossible)", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={{ ...BASE, endTime: "24:00" }} choices={CHOICES} />);
    expect(box()).toBeChecked();
    await user.click(box());
    const end = screen.getByLabelText("À (heure)");
    expect(end).toBeEnabled();
    expect(end).toHaveValue("");
  });

  it("case cochée, puis « Toute la journée » coché puis décoché : la case minuit reste cochée", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    await user.click(box());
    const allDay = screen.getByRole("checkbox", { name: "Toute la journée" });
    await user.click(allDay);
    expect(screen.queryByRole("checkbox", { name: "Jusqu'à minuit" })).toBeNull();
    await user.click(allDay);
    expect(box()).toBeChecked();
    expect(screen.getByLabelText("À (heure)")).toBeDisabled();
  });

  it("« Toute la journée » avec case minuit cochée avant : aucune heure de fin envoyée", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    await user.click(box());
    await user.click(screen.getByRole("checkbox", { name: "Toute la journée" }));
    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    const fd = await sent();
    expect(fd.getAll("endTime")).toEqual([]);
  });
});
