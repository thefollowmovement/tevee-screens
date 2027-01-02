// @vitest-environment jsdom
// QA T24 : conseils du formulaire de campagne — créneau qui passe minuit,
// « tous les jours » 22:00–01:00 (refusé : pas d'avertissement mais le
// conseil reste), « Toute la journée » cochée, modification d'une campagne en
// cours, anglais avec un autre réglage, téléphone (conseil dans le fil de
// l'étape, récapitulatif visible), et envoi jamais bloqué.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, getDefaultNormalizer, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSpaces } from "@/i18n/spaces";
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
  frequency: "once",
  weekdays: [],
  allDay: false,
  startTime: "22:00",
  endTime: "01:00",
  startDate: "2026-12-02",
  endDate: "2026-12-03",
  mode: "replace",
};

const SOON_FR = "Votre campagne commence très bientôt\u00a0: vos écrans risquent de la recevoir avec quelques minutes de retard.";
const SHORT_FR = "Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.";
/**
 * Recherche au texte exact (`textContent`, sans normalisation, élément le plus
 * profond) et contrôle « même texte à la sorte d'espace près » : voir le
 * commentaire de `exactText` dans campaign-form.t24 (ce qui est vu, ce qui ne l'est pas).
 * Trois copies identiques (campaign-form.t24, campaign-form.t24.qa,
 * campaign-form.t101a.qa) : la règle `import-boundaries` interdit aux tests du
 * dossier des routes d'importer `src/test-utils/` ;
 * `src/campagnes-exact-text.t139.qa.test.tsx` vérifie qu'elles restent identiques.
 */
function deepestWithText(matches: (content: string) => boolean): HTMLElement[] {
  const all = [...document.body.querySelectorAll<HTMLElement>("*")].filter((el) => matches(el.textContent ?? ""));
  return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
}
function sameTextAnySpacing(text: string): HTMLElement[] {
  const normalize = getDefaultNormalizer();
  const loose = (s: string) => normalize(normalizeSpaces(s));
  const byOwnText = screen.queryAllByText(normalizeSpaces(text));
  const byContent = deepestWithText((content) => loose(content) === loose(text));
  return [...new Set([...byOwnText, ...byContent])];
}
function exactText(text: string): HTMLElement[] {
  const found = deepestWithText((content) => content === text);
  expect(sameTextAnySpacing(text), `« ${text} » trouvé à l'espace près (autre sorte d'espace, espace en trop ou élément voisin)`).toHaveLength(found.length);
  return found;
}
/** Message de `exactText` quand le texte n'est trouvé qu'à l'espace près (sorte d'espace, espace en trop, élément voisin). */
const SPACING_ONLY = /trouvé à l'espace près \(autre sorte d'espace, espace en trop ou élément voisin\)/;
const soon = () => exactText(SOON_FR);
const short = () => exactText(SHORT_FR);
const clock = (iso: string) => vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(iso) });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
  clock("2026-12-01T10:00:00Z");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("QA T24 — créneau qui passe minuit", () => {
  it("une seule fois 22:00 → 01:00 le lendemain : 3 h, aucun avertissement", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(screen.getByTestId("conseil-quand")).toBeInTheDocument();
    expect(short()).toHaveLength(0);
    expect(soon()).toHaveLength(0);
  });

  it("une seule fois 23:30 → 00:29 le lendemain : « Diffusion courte »", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, startTime: "23:30", endTime: "00:29" }} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
  });

  it("créée à 23:56 pour minuit : « très bientôt »", () => {
    clock("2026-12-02T22:56:00Z");
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, startDate: "2026-12-03", endDate: "2026-12-03", startTime: "00:00", endTime: "02:00" }}
        choices={CHOICES}
      />,
    );
    expect(soon()).toHaveLength(2);
  });

  it("tous les jours 22:00–01:00 : horaire refusé, aucun avertissement, conseil toujours affiché", () => {
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, frequency: "daily", endDate: "2026-12-31" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("conseil-quand")).toHaveTextContent("Vos écrans vérifient les nouveautés toutes les 5 minutes.");
    expect(screen.getByTestId("conseil-recap")).toBeInTheDocument();
    expect(short()).toHaveLength(0);
    expect(soon()).toHaveLength(0);
  });
});

describe("QA T24 — suivi de la saisie", () => {
  it("« Toute la journée » cochée : l'avertissement « Diffusion courte » disparaît, décochée il revient", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, startTime: "10:00", endTime: "10:30", endDate: "2026-12-02" }} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
    const allDay = screen.getByRole("checkbox", { name: "Toute la journée" });
    fireEvent.click(allDay);
    expect(short()).toHaveLength(0);
    fireEvent.click(allDay);
    expect(short()).toHaveLength(2);
  });

  it("heure de fin vidée : avertissement retiré (horaire incomplet), conseil gardé", () => {
    const { container } = render(
      <CampaignForm espaceClientId="espace-a" initial={{ ...BASE, startTime: "10:00", endTime: "10:30", endDate: "2026-12-02" }} choices={CHOICES} />,
    );
    expect(short()).toHaveLength(2);
    fireEvent.change(container.querySelector("#campagne-heure-fin")!, { target: { value: "" } });
    expect(short()).toHaveLength(0);
    expect(screen.getByTestId("conseil-quand")).toBeInTheDocument();
  });

  it("modification d'une campagne déjà en cours (début passé) : pas de « très bientôt »", () => {
    // 2 décembre 2026, 22:30 à Paris : la campagne 22:00 → 01:00 est en cours.
    clock("2026-12-02T21:30:00Z");
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={BASE} choices={CHOICES} />);
    expect(soon()).toHaveLength(0);
  });

  it("création d'une campagne dont le début est déjà passé (même jour) : « très bientôt »", () => {
    clock("2026-12-02T21:30:00Z");
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(soon()).toHaveLength(2);
  });
});

describe("QA T24 — anglais avec un autre réglage", () => {
  it("10 min / 30 min : texte et avertissements en anglais aux deux endroits", () => {
    // 21:52 à Paris, début 22:00 : 8 minutes < 10.
    clock("2026-12-02T20:52:00Z");
    render(
      <CampaignForm
        locale="en"
        espaceClientId="espace-a"
        initial={{ ...BASE, endTime: "22:20", endDate: "2026-12-02" }}
        choices={CHOICES}
        advice={{ collectIntervalMinutes: 10, advisedMinDurationMinutes: 30 }}
      />,
    );
    for (const id of ["conseil-quand", "conseil-recap"]) {
      expect(screen.getByTestId(id)).toHaveTextContent(
        "Tip: Your screens check for updates every 10 minutes. To make sure your campaign plays: set it up at least 10 minutes before it starts, and plan at least 30 minutes of airtime.",
      );
    }
    expect(screen.getAllByText("Your campaign starts very soon: your screens may receive it a few minutes late.")).toHaveLength(2);
    expect(screen.getAllByText("Short airtime: a campaign shorter than 30 minutes may go almost unnoticed.")).toHaveLength(2);
  });
});

describe("QA T24 — téléphone et jamais bloquant", () => {
  it("le conseil est dans l'étape « Quand ? », juste avant l'étape 5 ; le récapitulatif n'est pas caché sur petit écran", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    const when = screen.getByRole("heading", { name: "4. Quand\u00a0?" }).closest("section")!;
    expect(within(when).getByTestId("conseil-quand")).toBeInTheDocument();
    const aside = screen.getByRole("complementary", { name: "En clair" });
    expect(aside.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(aside.className).not.toMatch(/(^|\s)(sm|md):hidden/);
    // Ordre du document (lecture sur téléphone, une seule colonne) : conseil de l'étape avant le récapitulatif.
    const quand = screen.getByTestId("conseil-quand");
    const recap = screen.getByTestId("conseil-recap");
    expect(quand.compareDocumentPosition(recap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("avertissements affichés : aucun champ n'est marqué invalide, aucun message d'erreur, envoi accepté", async () => {
    clock("2026-12-02T20:58:00Z");
    const { container } = render(
      <CampaignForm espaceClientId="espace-a" initial={{ ...BASE, endTime: "22:10", endDate: "2026-12-02" }} choices={CHOICES} />,
    );
    expect(soon()).toHaveLength(2);
    expect(short()).toHaveLength(2);
    expect(container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Créer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
  });
});

describe("QA T139 — aide `exactText` (copie de campaign-form.t24) : texte coupé en plusieurs nœuds", () => {
  const rest = SOON_FR.slice("Votre campagne commence très bientôt".length);

  it("texte exact dans un `<span>` d'un `<li>`, coupé par un `<b>` : trouvé une fois, le `<span>`", () => {
    render(
      <ul>
        <li>
          <span>
            Votre campagne commence <b>très bientôt</b>
            {rest}
          </span>
        </li>
      </ul>,
    );
    const found = soon();
    expect(found).toHaveLength(1);
    expect(found[0]!.tagName).toBe("SPAN");
  });

  it("même texte coupé avec une espace fine insécable avant « : » : une absence vérifiée échoue", () => {
    render(
      <p>
        Votre campagne commence <b>très bientôt</b>
        {rest.replace("\u00a0", "\u202f")}
      </p>,
    );
    expect(() => soon()).toThrow(SPACING_ONLY);
  });

  it("texte suivi d'un `<span>` voisin dans le même `<li>`, espace ordinaire avant « : » : une absence vérifiée échoue", () => {
    render(
      <ul>
        <li>
          {SOON_FR.replace("\u00a0", " ")} <span aria-hidden="true">⚠</span>
        </li>
      </ul>,
    );
    expect(() => soon()).toThrow(SPACING_ONLY);
  });

  it("double espace, espace au début, retour à la ligne à la fin (insécable juste) : une absence vérifiée échoue à chaque fois", () => {
    for (const wrong of [SOON_FR.replace("Votre campagne", "Votre  campagne"), ` ${SOON_FR}`, `${SOON_FR}\n`]) {
      const { unmount } = render(<p>{wrong}</p>);
      expect(() => soon(), JSON.stringify(wrong)).toThrow(SPACING_ONLY);
      unmount();
    }
  });
});
