// @vitest-environment jsdom
// T24 : conseils dans le formulaire de campagne — encadré permanent aux étapes
// « Quand ? » et « En clair » (récapitulatif), avertissements orange aux bornes
// (4 min 59 / 5 min ; 59 min / 1 h), changement d'heure, anglais, réglage
// venu du serveur, et jamais de blocage de l'enregistrement.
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

/** Une seule fois, le 2 décembre 2026 de 11:10 à 12:10 (heure de Paris). */
const BASE: FormValues = {
  name: "Promo flash",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "once",
  weekdays: [],
  allDay: false,
  startTime: "11:10",
  endTime: "12:10",
  startDate: "2026-12-02",
  endDate: "2026-12-02",
  mode: "replace",
};

const ADVICE_FR =
  "Vos écrans vérifient les nouveautés toutes les 5 minutes. Pour être sûr que votre campagne passe\u00a0: programmez-la au moins 5 minutes avant son début, et prévoyez au moins 1 heure de diffusion.";
const SOON_FR = "Votre campagne commence très bientôt\u00a0: vos écrans risquent de la recevoir avec quelques minutes de retard.";
const SHORT_FR = "Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.";

/** 11:10 à Paris le 2 décembre 2026 = 10:10 UTC. */
const START = Date.parse("2026-12-02T10:10:00Z");
const clock = (at: number | Date) => vi.useFakeTimers({ toFake: ["Date"], now: at });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
  clock(Date.parse("2026-12-01T10:00:00Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const whenStep = () => screen.getByRole("heading", { name: "4. Quand\u00a0?" }).closest("section")!;
const recap = () => screen.getByRole("complementary", { name: "En clair" });
/**
 * `exactText(text)` : éléments dont le texte est exactement `text` (espace
 * insécable comprise, AUCUNE normalisation des espaces). Le texte d'un élément est
 * son `textContent` : un texte coupé en plusieurs nœuds (`<b>` au milieu) est
 * trouvé aussi (T139). Seul l'élément le plus profond compte : ses ancêtres au
 * même texte ne sont pas rendus en double.
 *
 * Contrôle (`sameTextAnySpacing`) : union, sans doublons, de l'ancienne recherche
 * `queryAllByText(normalizeSpaces(text))` (nœuds texte propres d'un élément,
 * rognés, espaces regroupées) et des éléments les plus profonds dont le
 * `textContent`, insécables changées en espaces puis rogné et regroupé, vaut le
 * texte traité de même. S'il trouve plus d'éléments que la recherche exacte,
 * `exactText` échoue. Une absence vérifiée par `toHaveLength(0)` voit donc aussi :
 * autre sorte d'espace avant le signe (ordinaire, fine insécable), double espace,
 * espace au début ou à la fin, retour à la ligne, texte coupé en plusieurs nœuds,
 * texte précédé ou suivi d'un élément voisin (`<span>⚠</span> …`) dans le même
 * élément. Dans ce dernier cas, même écrit juste, le texte fait échouer (la
 * recherche exacte ne le trouve pas) : le vérifier autrement. Le message d'échec
 * (« trouvé à l'espace près (autre sorte d'espace, espace en trop ou élément
 * voisin) ») couvre tous ces cas.
 * Limite : un texte juste placé à côté d'une icône dans le même élément
 * (`<li><span>⚠</span> texte</li>`) fait donc échouer `exactText` ; le vrai
 * formulaire n'a pas cette structure.
 * Pas vu : un texte qui diffère autrement que par les espaces, un texte pris dans
 * un nœud texte plus long, ou un voisin plus un texte coupé par `<b>` avec une
 * espace ordinaire (`<li><span>⚠</span> Diffusion <b>courte</b> : …</li>` : ni le
 * nœud texte propre du `<li>` ni son `textContent` ne valent le texte cherché).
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

describe("T24 — encadré de conseil permanent", () => {
  it("affiché à l'étape « Quand ? » et dans le récapitulatif « En clair », même sans avertissement", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(within(whenStep()).getByTestId("conseil-quand").textContent).toContain(`Conseil\u00a0: ${ADVICE_FR}`);
    expect(within(recap()).getByTestId("conseil-recap").textContent).toContain(`Conseil\u00a0: ${ADVICE_FR}`);
    expect(soon()).toHaveLength(0);
    expect(short()).toHaveLength(0);
  });

  it("T101a : « Conseil » puis espace insécable avant « : », texte exact aux deux endroits ; anglais « Tip: » sans espace", () => {
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    for (const id of ["conseil-quand", "conseil-recap"]) {
      expect(screen.getByTestId(id).querySelector("p")!.textContent, id).toBe(`Conseil\u00a0: ${ADVICE_FR}`);
    }
    unmount();
    render(<CampaignForm locale="en" espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    for (const id of ["conseil-quand", "conseil-recap"]) {
      expect(screen.getByTestId(id).querySelector("p")!.textContent, id).toBe(
        "Tip: Your screens check for updates every 5 minutes. To make sure your campaign plays: set it up at least 5 minutes before it starts, and plan at least 1 hour of airtime.",
      );
    }
  });

  it("affiché aussi quand le formulaire est incomplet (pas d'avertissement sans horaire valide)", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, startTime: "", endTime: "" }} choices={CHOICES} />);
    expect(screen.getByTestId("conseil-quand").textContent).toContain(ADVICE_FR);
    expect(screen.getByTestId("conseil-recap").textContent).toContain(ADVICE_FR);
    expect(soon()).toHaveLength(0);
    expect(short()).toHaveLength(0);
  });

  it("téléphone : rien de cliquable dans l'encadré, texte qui revient à la ligne", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, endTime: "11:20" }} choices={CHOICES} />);
    for (const box of [screen.getByTestId("conseil-quand"), screen.getByTestId("conseil-recap")]) {
      expect(box.querySelectorAll("a, button, input, select, textarea")).toHaveLength(0);
      expect(box.outerHTML).not.toMatch(/nowrap|truncate|w-\[\d/);
    }
  });

  it("réglage du serveur : les valeurs données sont reprises dans le texte et les seuils", () => {
    clock(START - 8 * 60_000);
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, endTime: "11:50" }}
        choices={CHOICES}
        advice={{ collectIntervalMinutes: 10, advisedMinDurationMinutes: 30 }}
      />,
    );
    expect(screen.getByTestId("conseil-quand").textContent).toContain(
      "Vos écrans vérifient les nouveautés toutes les 10 minutes. Pour être sûr que votre campagne passe\u00a0: programmez-la au moins 10 minutes avant son début, et prévoyez au moins 30 minutes de diffusion.",
    );
    // 8 minutes avant, intervalle de 10 : bientôt ; 40 minutes de diffusion, conseil de 30 : pas courte.
    expect(soon()).toHaveLength(2);
    expect(short()).toHaveLength(0);
  });
});

describe("T24 — avertissements orange (jamais bloquants)", () => {
  it("début dans 4 min 59 : avertissement aux deux endroits, en orange", () => {
    clock(START - (4 * 60_000 + 59_000));
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    const inWhen = within(whenStep()).getByTestId("avertissement-bientot-quand");
    expect(inWhen.textContent).toBe(SOON_FR);
    expect(inWhen.className).toMatch(/text-\[#7A4300\]/);
    expect(within(recap()).getByTestId("avertissement-bientot-recap").textContent).toBe(SOON_FR);
  });

  it("début dans 5 min pile : aucun avertissement", () => {
    clock(START - 5 * 60_000);
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(soon()).toHaveLength(0);
  });

  it("créneau de 59 min : « Diffusion courte » ; 1 h : rien", () => {
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, endTime: "12:09" }} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
    expect(within(whenStep()).getByTestId("avertissement-court-quand").className).toMatch(/text-\[#7A4300\]/);
    unmount();
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(short()).toHaveLength(0);
  });

  it("l'avertissement suit la saisie (heure de fin changée)", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    expect(short()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Heure de fin"), { target: { value: "11:40" } });
    expect(short()).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Heure de fin"), { target: { value: "13:00" } });
    expect(short()).toHaveLength(0);
  });

  it("tous les jours : durée de la plage horaire (17:00–17:59 courte, 17:00–18:00 non)", () => {
    const daily: FormValues = { ...BASE, frequency: "daily", startTime: "17:00", endTime: "17:59", startDate: "2026-12-01", endDate: "2026-12-31" };
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={daily} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
    unmount();
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...daily, endTime: "18:00" }} choices={CHOICES} />);
    expect(short()).toHaveLength(0);
  });

  it("certains jours : le prochain jour coché compte pour « très bientôt »", () => {
    // Mercredi 2 décembre 2026, 11:08 à Paris.
    clock(START - 2 * 60_000);
    const weekdays: FormValues = { ...BASE, frequency: "weekdays", weekdays: [3], startDate: "2026-12-01", endDate: "2026-12-31" };
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={weekdays} choices={CHOICES} />);
    expect(soon()).toHaveLength(2);
    unmount();
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...weekdays, weekdays: [4] }} choices={CHOICES} />);
    expect(soon()).toHaveLength(0);
  });

  it("changement d'heure : le 29/03/2026, 01:30 → 03:20 ne dure que 50 minutes (« Diffusion courte »)", () => {
    clock(Date.parse("2026-03-20T10:00:00Z"));
    const dst: FormValues = { ...BASE, startDate: "2026-03-29", endDate: "2026-03-29", startTime: "01:30", endTime: "03:20" };
    const { unmount } = render(<CampaignForm espaceClientId="espace-a" initial={dst} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
    unmount();
    // Même horaire la veille : 1 h 50, pas d'avertissement.
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...dst, startDate: "2026-03-28", endDate: "2026-03-28" }} choices={CHOICES} />);
    expect(short()).toHaveLength(0);
  });

  it("changement d'heure : 01:57 le 29/03/2026 pour un début à 03:00 = 3 minutes → « très bientôt »", () => {
    clock(Date.parse("2026-03-29T00:57:00Z"));
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, startDate: "2026-03-29", endDate: "2026-03-29", startTime: "03:00", endTime: "06:00" }}
        choices={CHOICES}
      />,
    );
    expect(soon()).toHaveLength(2);
  });

  it("jamais bloquant : avec les deux avertissements, « Créer la campagne » envoie le formulaire", async () => {
    clock(START - 60_000);
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...BASE, endTime: "11:15" }} choices={CHOICES} />);
    expect(soon()).toHaveLength(2);
    expect(short()).toHaveLength(2);
    const submit = screen.getByRole("button", { name: "Créer la campagne" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.get("startTime")).toBe("11:10");
    expect(fd.get("endTime")).toBe("11:15");
  });

  it("jamais bloquant : modification d'une campagne avec un créneau court, « Enregistrer » envoie le formulaire", async () => {
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={{ ...BASE, endTime: "11:30" }} choices={CHOICES} />);
    expect(short()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Enregistrer la campagne" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
  });

  it("une seule des deux copies est annoncée aux lecteurs d'écran", () => {
    clock(START - 60_000);
    render(<CampaignForm espaceClientId="espace-a" initial={BASE} choices={CHOICES} />);
    const live = (id: string) => screen.getByTestId(id).querySelectorAll("[aria-live]").length;
    expect(live("conseil-quand")).toBe(1);
    expect(live("conseil-recap")).toBe(0);
  });
});

describe("T24 — anglais", () => {
  it("conseil et avertissements en anglais, sans un mot de français", () => {
    clock(START - 60_000);
    render(<CampaignForm locale="en" espaceClientId="espace-a" initial={{ ...BASE, endTime: "11:15" }} choices={CHOICES} />);
    const box = screen.getByTestId("conseil-quand");
    expect(box).toHaveTextContent(
      "Tip: Your screens check for updates every 5 minutes. To make sure your campaign plays: set it up at least 5 minutes before it starts, and plan at least 1 hour of airtime.",
    );
    expect(screen.getAllByText("Your campaign starts very soon: your screens may receive it a few minutes late.")).toHaveLength(2);
    expect(screen.getAllByText("Short airtime: a campaign shorter than 1 hour may go almost unnoticed.")).toHaveLength(2);
    for (const id of ["conseil-quand", "conseil-recap"]) {
      expect(screen.getByTestId(id).textContent).not.toMatch(/écran|campagne|diffusion|heure|Conseil/);
    }
  });
});

describe("T139 — aide `exactText` : texte coupé en plusieurs nœuds", () => {
  const rest = SHORT_FR.slice("Diffusion courte".length);

  it("texte exact coupé par un `<b>` : trouvé une fois, l'élément le plus profond (pas ses ancêtres)", () => {
    render(
      <section>
        <p>
          Diffusion <b>courte</b>
          {rest}
        </p>
      </section>,
    );
    const found = short();
    expect(found).toHaveLength(1);
    expect(found[0]!.tagName).toBe("P");
  });

  it("même texte coupé, espace ordinaire avant « : » : une absence vérifiée échoue (le texte n'est pas ignoré)", () => {
    render(
      <p>
        Diffusion <b>courte</b>
        {rest.replace("\u00a0", " ")}
      </p>,
    );
    expect(() => short()).toThrow(SPACING_ONLY);
  });

  it("texte précédé d'un `<span>` voisin dans le même `<li>`, espace ordinaire avant « : » : une absence vérifiée échoue", () => {
    render(
      <ul>
        <li>
          <span aria-hidden="true">⚠</span> {SHORT_FR.replace("\u00a0", " ")}
        </li>
      </ul>,
    );
    expect(() => short()).toThrow(SPACING_ONLY);
  });

  it("texte avec une double espace (insécable juste) : une absence vérifiée échoue", () => {
    render(<p>{SHORT_FR.replace("Diffusion courte", "Diffusion  courte")}</p>);
    expect(() => short()).toThrow(SPACING_ONLY);
  });
});
