// @vitest-environment jsdom
// QA T101b : texte exact des espaces avant « ; : ? ! » dans les formulaires du
// commerçant, au-delà des attentes une par une. Testing Library change
// l'insécable en espace ordinaire (`getByText`, `getByLabelText`,
// `toHaveTextContent`) : ici on lit `textContent` et les attributs lus par les
// lecteurs d'écran tels quels.
//
// - étiquette « Jour de fin (vide : le même jour) » (une seule fois) au texte exact ;
// - balayage de tout le texte affiché (campagne, diffusion express, liste d'un
//   écran, barre de publication) : aucune espace ordinaire ni fine insécable
//   (U+202F) avant « ; : ? ! » — l'application écrit l'insécable U+00A0.
//   Les noms saisis dans les données de test n'ont aucun de ces signes : tout
//   ce qui est trouvé vient de l'application.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "./campagnes/campaign-form";
import type { CampaignFormState } from "./campagnes/campaign-state";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./diffusion-express/express-form";
import { ItemsList, PublishBar, type EditorItem } from "./ecrans/[id]/editor";

const campaignActions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./campagnes/actions", () => campaignActions);
const expressActions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./diffusion-express/actions", () => expressActions);
const editorActions = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  modifierElement: vi.fn(),
  retirerElement: vi.fn(),
  reordonnerElements: vi.fn(),
  annulerModifications: vi.fn(),
  publierEcran: vi.fn(),
}));
vi.mock("./ecrans/[id]/actions", () => editorActions);

/** Espace ordinaire ou fine insécable juste avant « ; : ? ! » (le français affiché met l'insécable U+00A0). */
const WRONG_SPACE_BEFORE_SIGN = /[ \u202f][;:?!]/g;
const ATTRIBUTES = ["aria-label", "aria-description", "title", "placeholder", "alt"];

/** Chaque endroit fautif, avec un peu de contexte (le code du caractère fautif). */
function wrongSpaces(): string[] {
  const texts = [document.body.textContent ?? ""];
  for (const el of document.body.querySelectorAll("*")) {
    for (const name of ATTRIBUTES) {
      const value = el.getAttribute(name);
      if (value) texts.push(value);
    }
  }
  const found: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(WRONG_SPACE_BEFORE_SIGN)) {
      const at = m.index;
      const code = m[0].charCodeAt(0).toString(16).padStart(4, "0");
      found.push(`U+${code} : « ${text.slice(Math.max(0, at - 30), at + 10)} »`);
    }
  }
  return found;
}

const CHOICES: FormChoices = {
  media: [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }],
  screens: [
    { id: "s-vitrine", name: "Vitrine" },
    { id: "s-terrasse", name: "Terrasse" },
  ],
};
const ONCE: FormValues = {
  name: "Soirée",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "once",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};
const DAILY: FormValues = { ...ONCE, frequency: "daily", endDate: "2037-01-31" };

const scr = (id: string, name: string, extra: Partial<ExpressFormScreen> = {}): ExpressFormScreen => ({
  id,
  name,
  restaurantId: "r-1",
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: true,
  ...extra,
});
const EXPRESS: ExpressFormProps = {
  espaceClientId: "espace-a",
  media: [{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }],
  screens: [scr("s-vitrine", "Vitrine"), scr("s-terrasse", "Terrasse")],
  restaurants: [{ id: "r-1", name: "Le Comptoir" }],
  multiRestaurant: false,
  replacements: [
    { mediaName: "Ancienne promo", screenIds: ["s-vitrine"] },
    { mediaName: "Promo midi", screenIds: ["s-terrasse"] },
  ],
  defaults: { heureFin: "12:15", dateFin: "2026-11-26T12:15", dateMin: "2026-11-26T11:00", dateMax: "2026-12-03T11:00" },
  nowIso: "2026-11-26T10:00:00.000Z",
};

const item = (id: string, name: string, extra: Partial<EditorItem> = {}): EditorItem => ({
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
});

beforeEach(() => {
  for (const fn of [...Object.values(campaignActions), ...Object.values(expressActions), ...Object.values(editorActions)]) fn.mockReset();
  campaignActions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
});
afterEach(cleanup);

describe("QA T101b — espaces avant « ; : ? ! » au texte exact", () => {
  it("« une seule fois » : l'étiquette du jour de fin est « Jour de fin (vide\u00a0: le même jour) », insécable comprise", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={ONCE} choices={CHOICES} />);
    const field = screen.getByLabelText("Jour de fin (vide : le même jour)");
    const label = document.querySelector(`label[for="${field.id}"]`) ?? field.closest("label");
    expect(label, "étiquette du champ « Jour de fin »").not.toBeNull();
    expect(label!.textContent).toContain("Jour de fin (vide\u00a0: le même jour)");
  });

  it("formulaire de campagne (une seule fois, puis tous les jours) : aucune espace ordinaire ni fine avant « ; : ? ! »", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={ONCE} choices={CHOICES} />);
    // Témoin : le balayage voit bien les textes à insécable de la page.
    expect(document.body.textContent).toContain("\u00a0:");
    expect(wrongSpaces()).toEqual([]);
    unmount();

    render(<CampaignForm espaceClientId="espace-a" initial={DAILY} choices={CHOICES} />);
    await user.click(screen.getByRole("checkbox", { name: "Jusqu'à minuit" }));
    expect(screen.getByTestId("en-clair-ecrans").textContent).toContain("Écrans\u00a0:");
    expect(wrongSpaces()).toEqual([]);
  });

  it("diffusion express avec deux remplacements : séparateur « ; » précédé de l'insécable, rien d'autre de fautif", () => {
    render(<ExpressForm {...EXPRESS} />);
    expect(screen.getByTestId("recap-remplacement").textContent).toBe(
      "Remplacera la diffusion en cours sur\u00a0: Vitrine (« Ancienne promo »)\u00a0; Terrasse (« Promo midi »)",
    );
    expect(wrongSpaces()).toEqual([]);
  });

  it("liste d'un écran et barre de publication : « Durée », « Période », compteur, sans espace fautive", () => {
    render(
      <>
        <ItemsList
          screenId="ecran-1"
          espaceClientId="espace-a"
          items={[
            item("i-a", "Menu du midi", { durationSeconds: 15, durationLabel: "15 s" }),
            item("i-b", "Happy hour", { type: "video", periodLabel: "Du 25/10/2026 02:30 (heure d'hiver) au 01/12/2026 00:00" }),
          ]}
        />
        <PublishBar screenId="ecran-1" espaceClientId="espace-a" pendingChanges={2} />
      </>,
    );
    expect(document.body.textContent).toContain("Durée\u00a0: 15 s");
    expect(document.body.textContent).toContain("Période\u00a0: Du 25/10/2026 02:30 (heure d'hiver)");
    expect(wrongSpaces()).toEqual([]);
  });
});
