// @vitest-environment jsdom
// QA T15b1 : cas limites du choix des écrans par restaurant, sur le composant
// partagé (`ScreenPicker`) et dans le formulaire des campagnes (action simulée).
// - écrans grisés (diffusion express « pas encore prêt ») jamais cochés par une case de groupe ;
// - restaurant dont tous les écrans sont grisés : case de groupe inactive ;
// - identifiants inconnus dans la sélection (écran réattribué) : ni comptés, ni envoyés ;
// - décocher un écran d'un restaurant entier → case partielle ;
// - envoi après « Tout le restaurant » : exactement ces écrans, sans doublon, sans case de groupe ;
// - même nom d'écran dans deux restaurants ; singulier/pluriel du compteur ; zones ≥ 44 px.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "@/app/(client)/campagnes/campaign-form";
import { ScreenPicker, type PickerRestaurant, type PickerScreen } from "./screen-picker";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("@/app/(client)/campagnes/actions", () => actions);

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} });
});
afterEach(cleanup);

/** Le composant n'a pas d'état : petit hôte qui garde la sélection, comme les pages. */
function Host({
  screens,
  restaurants,
  multiRestaurant,
  initial = [],
  onChange,
}: {
  screens: PickerScreen[];
  restaurants: PickerRestaurant[];
  multiRestaurant: boolean;
  initial?: string[];
  onChange?: (ids: string[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>(initial);
  return (
    <fieldset>
      <legend>Écrans</legend>
      <ScreenPicker
        screens={screens}
        restaurants={restaurants}
        multiRestaurant={multiRestaurant}
        selected={new Set(selected)}
        onToggle={(ids, on) => {
          const next = on ? [...selected, ...ids.filter((id) => !selected.includes(id))] : selected.filter((id) => !ids.includes(id));
          setSelected(next);
          onChange?.(next);
        }}
      />
    </fieldset>
  );
}

const restaurantBlock = (name: string) => screen.getAllByTestId("restaurant").find((g) => g.dataset.restaurant === name)!;
const group = (name: string) => within(restaurantBlock(name)).getByTestId("tout-le-restaurant") as HTMLInputElement;
/** Case d'un écran dans le bloc d'un restaurant (le nom accessible contient aussi la note éventuelle). */
const boxIn = (restaurant: string, screenName: string) =>
  within(restaurantBlock(restaurant))
    .getAllByTestId("ecran-choix")
    .filter((l) => l.dataset.ecran === screenName)
    .map((l) => l.querySelector("input") as HTMLInputElement)
    .find((x) => x !== null)!;
const counter = () => screen.getByTestId("compteur-ecrans");

const R: PickerRestaurant[] = [
  { id: "r-bastille", name: "Bastille" },
  { id: "r-nation", name: "Nation" },
];

describe("QA T15b1 — ScreenPicker : écrans grisés (diffusion express « pas encore prêt »)", () => {
  const screens: PickerScreen[] = [
    { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
    { id: "s-cave", name: "Cave", restaurantId: "r-bastille", disabled: true, note: "Pas encore prêt" },
    { id: "s-salle", name: "Salle", restaurantId: "r-nation", disabled: true, note: "Pas encore prêt" },
  ];

  it("« Tous les restaurants » ne coche jamais un écran grisé ; le compteur ne le compte pas", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Host screens={screens} restaurants={R} multiRestaurant onChange={onChange} />);
    const all = screen.getByTestId("tous-restaurants") as HTMLInputElement;
    expect(all.closest("label")).toHaveTextContent("0 sur 1");
    await user.click(all);
    expect(onChange).toHaveBeenLastCalledWith(["s-bar"]);
    expect(boxIn("Bastille", "Bar")).toBeChecked();
    expect(boxIn("Bastille", "Cave")).not.toBeChecked();
    expect(boxIn("Bastille", "Cave")).toBeDisabled();
    expect(boxIn("Nation", "Salle")).not.toBeChecked();
    expect(all.checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    expect(counter()).toHaveTextContent("1 écran dans 1 restaurant sélectionné");
    expect(counter().textContent).not.toMatch(/sélectionnés/);
  });

  it("restaurant dont tous les écrans sont grisés : sa case de groupe est inactive (« 0 sur 0 »)", () => {
    render(<Host screens={screens} restaurants={R} multiRestaurant />);
    expect(group("Nation")).toBeDisabled();
    expect(group("Nation").closest("label")).toHaveTextContent("0 sur 0");
    expect(group("Bastille")).not.toBeDisabled();
  });

  it("un écran grisé présent dans la sélection reçue n'est ni coché ni compté", () => {
    render(<Host screens={screens} restaurants={R} multiRestaurant initial={["s-cave", "s-salle"]} />);
    expect(boxIn("Bastille", "Cave")).not.toBeChecked();
    expect(boxIn("Nation", "Salle")).not.toBeChecked();
    expect(group("Bastille").checked).toBe(false);
    expect(group("Bastille").indeterminate).toBe(false);
    expect(counter()).toHaveTextContent("0 écran sélectionné");
  });

  it("la note d'un écran grisé est reliée à sa case (aria-describedby)", () => {
    render(<Host screens={screens} restaurants={R} multiRestaurant />);
    const cave = boxIn("Bastille", "Cave");
    expect(cave).toHaveAccessibleDescription("Pas encore prêt");
  });
});

describe("QA T15b1 — ScreenPicker : regroupement et identifiants", () => {
  it("écran dont le restaurant n'est pas dans la liste (autre client, données incohérentes) : listé à part, nom du restaurant jamais affiché", () => {
    const screens: PickerScreen[] = [
      { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
      { id: "s-x", name: "Écran déplacé", restaurantId: "r-inconnu" },
    ];
    render(<Host screens={screens} restaurants={R} multiRestaurant />);
    const others = screen.getByRole("list", { name: "Autres écrans" });
    expect(within(others).getByRole("checkbox", { name: "Écran déplacé" })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("r-inconnu");
    // Nation n'a pas d'écran : pas de bloc.
    expect(screen.getAllByTestId("restaurant").map((g) => g.dataset.restaurant)).toEqual(["Bastille"]);
  });

  it("identifiants inconnus dans la sélection (écran réattribué) : ignorés par le compteur et les cases de groupe", () => {
    const screens: PickerScreen[] = [
      { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
      { id: "s-salle", name: "Salle", restaurantId: "r-nation" },
    ];
    render(<Host screens={screens} restaurants={R} multiRestaurant initial={["s-bar", "s-fantome"]} />);
    expect(counter()).toHaveTextContent("1 écran dans 1 restaurant sélectionné");
    expect(group("Bastille").checked).toBe(true);
    expect((screen.getByTestId("tous-restaurants") as HTMLInputElement).indeterminate).toBe(true);
    expect(screen.getByTestId("tous-restaurants").closest("label")).toHaveTextContent("1 sur 2");
  });

  it("même nom d'écran dans deux restaurants : deux cases distinctes, chacune cochée seule", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const screens: PickerScreen[] = [
      { id: "s-v1", name: "Vitrine", restaurantId: "r-bastille" },
      { id: "s-v2", name: "Vitrine", restaurantId: "r-nation" },
    ];
    render(<Host screens={screens} restaurants={R} multiRestaurant onChange={onChange} />);
    await user.click(boxIn("Nation", "Vitrine"));
    expect(onChange).toHaveBeenLastCalledWith(["s-v2"]);
    expect(boxIn("Bastille", "Vitrine")).not.toBeChecked();
    expect(group("Nation").checked).toBe(true);
    expect(group("Bastille").checked).toBe(false);
  });

  it("cases de groupe sans `name` (jamais envoyées) ; chaque case dans un `<label>` d'au moins 44 px (min-h-11)", () => {
    const screens: PickerScreen[] = [
      { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
      { id: "s-salle", name: "Salle", restaurantId: "r-nation" },
    ];
    render(<Host screens={screens} restaurants={R} multiRestaurant />);
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(5); // tous + 2 restaurants + 2 écrans
    for (const b of boxes) {
      expect(b.type).toBe("checkbox");
      const label = b.closest("label");
      expect(label).not.toBeNull();
      expect(label!.className).toMatch(/\bmin-h-11\b/);
    }
    const named = boxes.filter((b) => b.name !== "");
    expect(named.map((b) => [b.name, b.value])).toEqual([
      ["screenIds", "s-bar"],
      ["screenIds", "s-salle"],
    ]);
  });

  it("un seul restaurant : « Tous les écrans », compteur sans le mot « restaurant », même avec un écran sans restaurant", async () => {
    const user = userEvent.setup();
    const screens: PickerScreen[] = [
      { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
      { id: "s-reserve", name: "Réserve", restaurantId: null },
    ];
    render(<Host screens={screens} restaurants={[R[0]!]} multiRestaurant={false} />);
    expect(screen.getByTestId("tous-ecrans")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Réserve" }));
    expect(counter()).toHaveTextContent("1 écran sélectionné");
    await user.click(screen.getByTestId("tous-ecrans"));
    expect(counter()).toHaveTextContent("2 écrans sélectionnés");
    expect(document.body.textContent).not.toMatch(/restaurant/i);
  });
});

// ── Formulaire des campagnes ──

const MEDIA: FormChoices["media"] = [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }];
const CHOICES: FormChoices = {
  media: MEDIA,
  screens: [
    { id: "s-bar", name: "Bar", restaurantId: "r-nation" },
    { id: "s-caisse", name: "Caisse", restaurantId: "r-bastille" },
    { id: "s-salle", name: "Salle", restaurantId: "r-nation" },
    { id: "s-terrasse", name: "Terrasse", restaurantId: "r-bastille" },
    { id: "s-vitrine", name: "Vitrine", restaurantId: "r-bastille" },
  ],
  restaurants: R,
  multiRestaurant: true,
};
const VALUES: FormValues = {
  name: "Happy hour",
  mediaIds: ["m-menu"],
  screenIds: [],
  frequency: "daily",
  weekdays: [],
  allDay: true,
  startTime: "",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};

async function submit(user: ReturnType<typeof userEvent.setup>, label: string): Promise<FormData> {
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
  return actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
}

describe("QA T15b1 — formulaire des campagnes : parcours de sélection", () => {
  it("cocher « Tout le restaurant » puis envoyer : exactement les écrans de ce restaurant, sans doublon ni case de groupe", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    await user.click(boxIn("Bastille", "Caisse")); // déjà un écran coché à la main
    await user.click(group("Bastille")); // partiel → tout le restaurant
    expect(group("Bastille").checked).toBe(true);
    const fd = await submit(user, "Créer la campagne");
    const sent = fd.getAll("screenIds");
    expect([...sent].sort()).toEqual(["s-caisse", "s-terrasse", "s-vitrine"]);
    expect(new Set(sent).size).toBe(sent.length);
    // Rien d'autre que des identifiants d'écrans du client : pas de valeur « on » d'une case de groupe.
    for (const [, v] of fd.entries()) expect(v).not.toBe("on");
  });

  it("décocher un écran d'un restaurant entièrement coché : la case du restaurant devient partielle « 2 sur 3 »", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    await user.click(group("Bastille"));
    await user.click(boxIn("Bastille", "Terrasse"));
    expect(group("Bastille").checked).toBe(false);
    expect(group("Bastille").indeterminate).toBe(true);
    expect(group("Bastille").closest("label")).toHaveTextContent("2 sur 3");
    expect(counter()).toHaveTextContent("2 écrans dans 1 restaurant sélectionnés");
    // Plus de « tout le restaurant Bastille » dans le résumé.
    expect(screen.getByTestId("en-clair-ecrans").textContent).toContain("Écrans\u00a0: 2 écrans dans 1 restaurant");
    expect(screen.getByTestId("en-clair-ecrans").textContent).not.toMatch(/tout le restaurant/);
    // Recocher la case partielle → tout le restaurant à nouveau.
    await user.click(group("Bastille"));
    expect(group("Bastille").checked).toBe(true);
    expect(group("Bastille").indeterminate).toBe(false);
  });

  it("un seul écran coché : compteur et résumé au singulier", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    await user.click(boxIn("Nation", "Bar"));
    expect(counter()).toHaveTextContent("1 écran dans 1 restaurant sélectionné");
    expect(counter().textContent).not.toMatch(/sélectionnés/);
    expect(screen.getByTestId("en-clair-ecrans").textContent).toBe("Écrans\u00a0: 1 écran dans 1 restaurant");
  });

  it("« Tous les restaurants » coché, décoché, recoché : chaque écran envoyé une seule fois", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    const all = screen.getByTestId("tous-restaurants");
    await user.click(boxIn("Nation", "Salle"));
    await user.click(all);
    await user.click(all);
    expect(counter()).toHaveTextContent("0 écran sélectionné");
    expect(screen.queryByTestId("en-clair-ecrans")).toBeNull();
    await user.click(all);
    const fd = await submit(user, "Créer la campagne");
    expect([...fd.getAll("screenIds")].sort()).toEqual(["s-bar", "s-caisse", "s-salle", "s-terrasse", "s-vitrine"]);
  });

  it("modification avec un écran qui n'est plus au client : ni case, ni nom, ni compté, ni envoyé", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId="espace-a"
        campaignId="c-1"
        choices={CHOICES}
        initial={{ ...VALUES, screenIds: ["s-caisse", "s-terrasse", "s-vitrine", "s-parti"] }}
      />,
    );
    expect(document.querySelector('input[value="s-parti"]')).toBeNull();
    expect(group("Bastille").checked).toBe(true);
    expect(group("Nation").indeterminate).toBe(false);
    expect(counter()).toHaveTextContent("3 écrans dans 1 restaurant sélectionnés");
    expect(screen.getByTestId("en-clair-ecrans").textContent).toContain("Écrans\u00a0: 3 écrans dans 1 restaurant (tout le restaurant Bastille)");
    const fd = await submit(user, "Enregistrer la campagne");
    expect([...fd.getAll("screenIds")].sort()).toEqual(["s-caisse", "s-terrasse", "s-vitrine"]);
  });

  it("modification : écran déplacé de Nation à Bastille depuis la création → compté dans Bastille, Nation vide", () => {
    const moved: FormChoices = {
      ...CHOICES,
      screens: CHOICES.screens.map((s) => (s.id === "s-bar" ? { ...s, restaurantId: "r-bastille" } : s)),
    };
    render(<CampaignForm espaceClientId="espace-a" campaignId="c-1" choices={moved} initial={{ ...VALUES, screenIds: ["s-bar"] }} />);
    expect(boxIn("Bastille", "Bar")).toBeChecked();
    expect(group("Bastille").indeterminate).toBe(true);
    expect(group("Bastille").closest("label")).toHaveTextContent("1 sur 4");
    expect(group("Nation").checked).toBe(false);
    expect(group("Nation").indeterminate).toBe(false);
    expect(group("Nation").closest("label")).toHaveTextContent("0 sur 1");
  });

  it("aucun écran coché puis envoi : aucun `screenIds` envoyé (l'erreur vient du serveur)", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    const fd = await submit(user, "Créer la campagne");
    expect(fd.getAll("screenIds")).toEqual([]);
  });

  it("erreur « screenIds » renvoyée par le serveur : reliée à chaque case d'écran, pas aux cases de groupe", async () => {
    actions.enregistrerCampagne.mockResolvedValue({ status: "error", message: null, errors: { screenIds: "Choisissez au moins un écran." } });
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId="espace-a" initial={VALUES} choices={CHOICES} />);
    await submit(user, "Créer la campagne");
    await screen.findByText("Choisissez au moins un écran.");
    expect(boxIn("Bastille", "Caisse")).toHaveAccessibleDescription(/Choisissez au moins un écran\./);
    expect(group("Bastille")).not.toHaveAttribute("aria-describedby");
  });
});
