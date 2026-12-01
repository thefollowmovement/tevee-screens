// @vitest-environment jsdom
// QA T10b2a, tour 2 : horloge du récapitulatif quand l'horloge du navigateur
// est décalée de ±2 h par rapport au serveur (téléphone mal réglé), après le
// rafraîchissement des 30 s ; compteur de restaurants avec des écrans sans
// restaurant. L'action serveur est simulée.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));

const scr = (id: string, name: string, restaurantId: string | null): ExpressFormScreen => ({
  id,
  name,
  restaurantId: restaurantId as string,
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: true,
});

const SERVER_NOW = "2026-11-26T10:00:00.000Z"; // 11:00 à Paris

function props(overrides: Partial<ExpressFormProps> = {}): ExpressFormProps {
  return {
    espaceClientId: "espace-a",
    media: [{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }],
    screens: [scr("s-vitrine", "Vitrine", "r-1")],
    restaurants: [{ id: "r-1", name: "Le Comptoir" }],
    multiRestaurant: false,
    replacements: [],
    defaults: { heureFin: "12:15", dateFin: "2026-11-26T12:15", dateMin: "2026-11-26T11:00", dateMax: "2026-12-03T11:00" },
    nowIso: SERVER_NOW,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Rend le formulaire avec le navigateur décalé de `skewMs`, saisit `heure`, laisse passer `ticks` × 30 s. */
async function recapWithSkew(skewMs: number, heure: string, ticks: number) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date(Date.parse(SERVER_NOW) + skewMs) });
  render(<ExpressForm {...props()} />);
  fireEvent.click(screen.getByRole("radio", { name: "Jusqu'à une heure" }));
  fireEvent.change(screen.getByLabelText("Heure de fin"), { target: { value: heure } });
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
  }
  return screen.getByTestId("recap-fin").textContent;
}

describe("QA T10b2a tour 2 — récapitulatif avec une horloge de navigateur décalée", () => {
  it("navigateur en avance de 2 h : « 11:30 » reste aujourd'hui après 30 s (pas « demain »)", async () => {
    // Sans correction, le navigateur croit qu'il est 13:00 : 11:30 serait demain.
    expect(await recapWithSkew(0, "11:30", 1)).toBe("jusqu'à 11:30");
    cleanup();
    expect(await recapWithSkew(2 * 3_600_000, "11:30", 1)).toBe("jusqu'à 11:30");
    cleanup();
    expect(await recapWithSkew(2 * 3_600_000, "11:30", 4)).toBe("jusqu'à 11:30");
  });

  it("navigateur en retard de 2 h : « 10:30 » reste demain après 30 s (pas aujourd'hui)", async () => {
    // Sans correction, le navigateur croit qu'il est 09:00 : 10:30 serait aujourd'hui.
    expect(await recapWithSkew(-2 * 3_600_000, "10:30", 1)).toBe("jusqu'à demain 10:30");
    cleanup();
    expect(await recapWithSkew(-2 * 3_600_000, "10:30", 4)).toBe("jusqu'à demain 10:30");
  });

  it("navigateur en avance de 2 h : borne des 5 min jugée à l'heure du serveur (11:04 à préciser, 11:06 annoncée après 30 s)", async () => {
    expect(await recapWithSkew(2 * 3_600_000, "11:04", 1)).toBe("à préciser");
    cleanup();
    expect(await recapWithSkew(2 * 3_600_000, "11:06", 1)).toBe("jusqu'à 11:06");
    cleanup();
    // L'horloge avance bien (11:00:30 serveur) : 11:05 passe sous les 5 min.
    expect(await recapWithSkew(0, "11:05", 0)).toBe("jusqu'à 11:05");
    cleanup();
    expect(await recapWithSkew(2 * 3_600_000, "11:05", 1)).toBe("à préciser");
  });
});

describe("QA T10b2a tour 2 — compteur de restaurants", () => {
  it("plusieurs écrans sans restaurant ne comptent pour aucun restaurant", () => {
    render(
      <ExpressForm
        {...props({
          multiRestaurant: true,
          restaurants: [
            { id: "r-1", name: "Le Comptoir" },
            { id: "r-2", name: "La Gare" },
          ],
          screens: [scr("s-1", "Vitrine", "r-1"), scr("s-2", "Quai", "r-2"), scr("s-3", "Sans 1", null), scr("s-4", "Sans 2", null)],
        })}
      />,
    );
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("4 écrans dans 2 restaurants sélectionnés");
  });

  it("seulement des écrans sans restaurant : aucun « dans 1 restaurant » inventé", () => {
    render(
      <ExpressForm
        {...props({
          multiRestaurant: true,
          restaurants: [{ id: "r-1", name: "Le Comptoir" }, { id: "r-2", name: "La Gare" }],
          screens: [scr("s-3", "Sans 1", null), scr("s-4", "Sans 2", null)],
        })}
      />,
    );
    expect(screen.getByTestId("compteur-ecrans")).not.toHaveTextContent(/dans 1 restaurant/);
  });
});
