// @vitest-environment jsdom
// T28 — QA : le refus « campagne terminée » à l'écran, dans un navigateur
// simulé. Liste (« Reprendre ») et page de modification (« Enregistrer et
// diffuser »), en français et en anglais : message dans une zone lue par les
// lecteurs d'écran (role=alert), bouton toujours utilisable ensuite, campagne
// toujours présentée « en pause ». Les actions serveur sont simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { translate } from "@/i18n";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import type { CampaignActionState, CampaignFormState } from "./campaign-state";
import { CampaignRowActions } from "./row-actions";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const JARGON = /xibo|playlist|layout|schedule|event|display|http|\b[1-5]\d\d\b|sync|job/i;

const CHOICES: FormChoices = {
  media: [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }],
  screens: [{ id: "s-vitrine", name: "Vitrine" }],
};
const VALUES: FormValues = {
  name: "Soldes de janvier",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: "",
  endTime: "",
  startDate: "2025-01-01",
  endDate: "2025-01-31",
  mode: "replace",
};

describe.each([
  ["fr", fr],
  ["en", en],
] as const)("T28 QA — interface (%s)", (locale, dict) => {
  const ended = dict["campaignError.endedResume"];

  it("liste : « Reprendre » refusé → message lisible (role=alert), le bouton reste « Reprendre » et cliquable", async () => {
    const user = userEvent.setup();
    actions.reprendre.mockResolvedValue({ status: "error", message: ended } satisfies CampaignActionState);
    render(
      <CampaignRowActions campaignId="c-1" name="Soldes" espaceClientId="espace-a" paused retry={false} locale={locale} />,
    );
    const resumeName = translate(locale, "campaignActions.resumeLabel", { name: "Soldes" });
    await user.click(screen.getByRole("button", { name: resumeName }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(ended);
    expect(alert.textContent).not.toMatch(JARGON);
    // Pas de faux « c'est reparti » : aucun message de réussite.
    expect(screen.queryByRole("status")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: resumeName })).toBeEnabled());
    // Nouveau clic : nouvel envoi, même refus.
    await user.click(screen.getByRole("button", { name: resumeName }));
    await waitFor(() => expect(actions.reprendre).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole("alert")).textContent).toContain(ended);
  });

  it("modification : « Enregistrer et diffuser » refusé → message honnête (role=alert), encadré « en pause » gardé", async () => {
    const user = userEvent.setup();
    const message = `${dict["campaignForm.savedButStillPaused"]} ${ended}`;
    actions.enregistrerCampagne.mockResolvedValue({ status: "error", message, errors: {} } satisfies CampaignFormState);
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={VALUES} choices={CHOICES} paused locale={locale} />);
    const button = screen.getByRole("button", { name: dict["campaignForm.saveAndResume"] });
    await user.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).not.toMatch(JARGON);
    expect(screen.getByTestId("campagne-en-pause")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: dict["campaignForm.saveAndResume"] })).toBeEnabled());
  });
});
