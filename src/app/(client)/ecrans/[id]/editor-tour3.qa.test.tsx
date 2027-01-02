// @vitest-environment jsdom
// QA T08b (tour 3) : saisie refusée gardée tant que l'élément ne change pas
// côté serveur (version fondée sur `updatedAt`). Le « serveur » de ce fichier
// relit la liste comme Next après `revalidatePath`, avec une `revision` qui
// change à chaque écriture de l'élément (comme `updatedAt` en base).
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemsList, type EditorItem } from "./editor";
import { SAVED, type EditorActionState } from "./editor-state";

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

const server = { items: [] as EditorItem[], refresh: (() => undefined) as () => void };
function Harness() {
  const [items, setItems] = useState(server.items);
  useEffect(() => {
    server.refresh = () => setItems(server.items.map((i) => ({ ...i })));
  }, []);
  return <ItemsList screenId={SCREEN} espaceClientId={SPACE} items={items} />;
}
async function serverSet(items: EditorItem[]) {
  await act(async () => {
    server.items = items;
    server.refresh();
  });
}

// État publié : 8 s, sans période.
const MENU_R1 = item("i-a", "Menu du midi", { durationSeconds: 8, durationLabel: "8 s", revision: "2026-11-24T10:00:00.000Z" });
const HAPPY_R1 = item("i-b", "Happy hour", { type: "video", durationLabel: "automatique (vidéo en entier)", revision: "2026-11-24T10:00:00.000Z" });
// T08c : « 2e1 » est désormais refusé par le formulaire lui-même (sans envoi) ;
// le refus du serveur est donc provoqué par une période à l'envers.
const SAISIE = { duree: "21", debut: "2026-08-15T21:00", fin: "2026-08-01T09:00" };
const REFUS = "La fin de la période d'affichage doit être après son début.";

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
async function refuseOnMenu(user: ReturnType<typeof userEvent.setup>) {
  actions.modifierElement.mockResolvedValueOnce(refused(REFUS));
  await fill("Menu du midi", SAISIE);
  await user.click(fields("Menu du midi").save);
  await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(REFUS));
  expect(valuesOf("Menu du midi")).toEqual(SAISIE);
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  server.items = [MENU_R1, HAPPY_R1];
});
afterEach(cleanup);

describe("QA T08b tour 3 — saisie refusée et version de l'élément", () => {
  it("la version envoyée avec le formulaire est celle de l'élément affiché", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    const fd = actions.modifierElement.mock.calls[0]![1] as FormData;
    expect(fd.get("itemId")).toBe("i-a");
    expect(String(fd.get("version"))).toContain("2026-11-24T10:00:00.000Z");
  });

  it("refus, puis « Annuler » remet EXACTEMENT les mêmes valeurs (8 s, sans période) : champs = 8 / vide / vide, refus effacé", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    await serverSet([{ ...MENU_R1, revision: "2026-11-24T10:05:00.000Z" }, HAPPY_R1]);
    await waitFor(() => expect(valuesOf("Menu du midi")).toEqual({ duree: "8", debut: "", fin: "" }));
    expect(fields("Menu du midi").status()).toBeEmptyDOMElement();
    expect(row("Menu du midi")).toHaveTextContent("Durée : 8 s");
  });

  it("refus, puis rafraîchissements automatiques sans changement : la saisie refusée ET le message restent, même après une retouche non envoyée", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    await serverSet([MENU_R1, HAPPY_R1]);
    expect(valuesOf("Menu du midi")).toEqual(SAISIE);
    expect(fields("Menu du midi").status()).toHaveTextContent(REFUS);
    // Le commerçant commence à corriger, puis un autre rafraîchissement arrive.
    await fill("Menu du midi", { duree: "20" });
    await serverSet([MENU_R1, HAPPY_R1]);
    expect(valuesOf("Menu du midi")).toEqual({ ...SAISIE, duree: "20" });
  });

  it("refus sur A, puis l'élément B est enregistré (nouvelle version de B) : la saisie et le refus de A restent, B montre ses valeurs", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    const happyR2 = { ...HAPPY_R1, durationSeconds: 30, durationLabel: "30 s", revision: "2026-11-24T10:07:00.000Z" };
    actions.modifierElement.mockImplementationOnce(async () => {
      server.items = [MENU_R1, happyR2];
      server.refresh();
      return ok(SAVED);
    });
    await fill("Happy hour", { duree: "30" });
    await user.click(fields("Happy hour").save);
    await waitFor(() => expect(fields("Happy hour").status()).toHaveTextContent(SAVED));
    expect(valuesOf("Happy hour")).toEqual({ duree: "30", debut: "", fin: "" });
    expect(valuesOf("Menu du midi")).toEqual(SAISIE);
    expect(fields("Menu du midi").status()).toHaveTextContent(REFUS);
  });

  it("refus, puis correction enregistrée : le message de succès s'affiche (pas masqué par le changement de version) et les champs = valeurs enregistrées", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    const menuR2 = {
      ...MENU_R1,
      durationSeconds: 20,
      durationLabel: "20 s",
      fromValue: "2026-08-01T09:00",
      toValue: "2026-08-15T21:00",
      periodLabel: "Du 01/08/2026 09:00 au 15/08/2026 21:00",
      revision: "2026-11-24T10:09:00.000Z",
    };
    actions.modifierElement.mockImplementationOnce(async () => {
      server.items = [menuR2, HAPPY_R1];
      server.refresh();
      return ok(SAVED);
    });
    await fill("Menu du midi", { duree: "20" });
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(SAVED));
    expect(valuesOf("Menu du midi")).toEqual({ duree: "20", debut: "2026-08-01T09:00", fin: "2026-08-15T21:00" });
  });

  it("refus, « Annuler » (nouvelle version), puis NOUVEAU refus : la nouvelle saisie et le nouveau message sont bien gardés", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    const menuR2 = { ...MENU_R1, revision: "2026-11-24T10:05:00.000Z" };
    await serverSet([menuR2, HAPPY_R1]);
    await waitFor(() => expect(valuesOf("Menu du midi")).toEqual({ duree: "8", debut: "", fin: "" }));

    const second = { duree: "31", debut: "2026-09-10T09:00", fin: "2026-09-01T09:00" };
    actions.modifierElement.mockResolvedValueOnce(refused(REFUS));
    await fill("Menu du midi", second);
    await user.click(fields("Menu du midi").save);
    await waitFor(() => expect(fields("Menu du midi").status()).toHaveTextContent(REFUS));
    expect(valuesOf("Menu du midi")).toEqual(second);
    expect(String((actions.modifierElement.mock.calls[1]![1] as FormData).get("version"))).toContain("2026-11-24T10:05:00.000Z");
    // Rafraîchissement sans changement : toujours gardée.
    await serverSet([menuR2, HAPPY_R1]);
    expect(valuesOf("Menu du midi")).toEqual(second);
  });

  it("refus, puis déplacement (le serveur réécrit la position de TOUS les éléments, donc nouvelle version) : affichage cohérent — champs = valeurs enregistrées, pas de refus fantôme", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    actions.reordonnerElements.mockImplementationOnce(async () => {
      server.items = [
        { ...HAPPY_R1, revision: "2026-11-24T10:11:00.000Z" },
        { ...MENU_R1, revision: "2026-11-24T10:11:00.000Z" },
      ];
      server.refresh();
      return ok("Ordre enregistré.");
    });
    await user.click(screen.getByRole("button", { name: "Descendre « Menu du midi » d'une place" }));
    await waitFor(() => expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Happy hour", "Menu du midi"]));
    await waitFor(() => expect(valuesOf("Menu du midi")).toEqual({ duree: "8", debut: "", fin: "" }));
    expect(fields("Menu du midi").status()).toBeEmptyDOMElement();
    expect(valuesOf("Happy hour")).toEqual({ duree: "", debut: "", fin: "" });
    expect(fields("Happy hour").status()).toBeEmptyDOMElement();
  });

  it("refus, puis déplacement d'un élément dont la version ne change pas : la saisie refusée suit son élément", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await refuseOnMenu(user);
    actions.reordonnerElements.mockImplementationOnce(async () => {
      server.items = [HAPPY_R1, MENU_R1];
      server.refresh();
      return ok("Ordre enregistré.");
    });
    await user.click(screen.getByRole("button", { name: "Descendre « Menu du midi » d'une place" }));
    await waitFor(() => expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Happy hour", "Menu du midi"]));
    expect(valuesOf("Menu du midi")).toEqual(SAISIE);
    expect(valuesOf("Happy hour")).toEqual({ duree: "", debut: "", fin: "" });
  });
});
