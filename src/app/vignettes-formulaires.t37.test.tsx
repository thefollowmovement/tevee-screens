// @vitest-environment jsdom
// T37 : dans les formulaires de campagne et de diffusion express, les vignettes
// de la médiathèque ne sont téléchargées que quand elles deviennent visibles
// (`loading="lazy"`), comme sur la page Médiathèque.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormValues } from "./(client)/campagnes/campaign-form";
import { ExpressForm } from "./(client)/diffusion-express/express-form";

vi.mock("./(client)/campagnes/actions", () => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./(client)/diffusion-express/actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));

afterEach(cleanup);

const MEDIA = ["m-1", "m-2", "m-3"].map((id) => ({
  id,
  name: `Visuel ${id}`,
  type: "image" as const,
  thumbnailUrl: `/api/medias/${id}/vignette`,
  ready: true,
}));

function expectLazy(container: HTMLElement, ids: readonly string[]) {
  const images = [...container.querySelectorAll("img")];
  expect(images.map((i) => i.getAttribute("src")).sort()).toEqual(ids.map((id) => `/api/medias/${id}/vignette`));
  for (const image of images) expect(image.getAttribute("loading")).toBe("lazy");
}

describe("T37 — vignettes chargées seulement quand elles deviennent visibles", () => {
  it("formulaire de campagne : visuels choisis et visuels proposés", () => {
    const values: FormValues = {
      name: "Promo",
      mediaIds: ["m-1"],
      screenIds: ["s-1"],
      frequency: "daily",
      weekdays: [],
      allDay: true,
      startTime: "",
      endTime: "",
      startDate: "2037-01-01",
      endDate: "",
      mode: "replace",
    };
    const { container } = render(
      <CampaignForm
        espaceClientId="espace-a"
        campaignId="c-1"
        initial={values}
        choices={{ media: MEDIA, screens: [{ id: "s-1", name: "Vitrine" }] }}
        paused={false}
        locale="fr"
      />,
    );
    expectLazy(container, ["m-1", "m-2", "m-3"]);
  });

  it("formulaire de diffusion express", () => {
    const { container } = render(
      <ExpressForm
        espaceClientId="espace-a"
        media={MEDIA}
        screens={[]}
        restaurants={[]}
        multiRestaurant={false}
        replacements={[]}
        defaults={{ heureFin: "12:15", dateFin: "2026-11-26T12:15", dateMin: "2026-11-26T11:00", dateMax: "2026-12-03T11:00" }}
        nowIso="2026-11-26T10:00:00.000Z"
      />,
    );
    expectLazy(container, ["m-1", "m-2", "m-3"]);
  });
});
