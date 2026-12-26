// QA T80 — factorisation de `findAlways` (réconciliation) : même écart
// « mise en page introuvable » qu'avant T80, sur des milliers d'écrans tirés au
// hasard (graine fixe, rejouable). L'oracle reprend mot pour mot la recherche
// d'avant T80 (événement « toujours » de la campagne enregistrée, sinon de la
// première mise en page de l'écran qui diffuse la liste, puis la mise en page
// recréée cherchée une deuxième fois). Valeurs piégées : numéros en texte,
// absents, illisibles, en double, événements d'un autre groupe ou sans groupe,
// client désactivé. Aucune date fixe.
import { describe, expect, it } from "vitest";
import { compareScreen, type ExpectedScreen, type ObservedEvent, type ObservedScreen } from "./reconcile-compare";

/** Générateur pseudo-aléatoire à graine (mulberry32) : même suite à chaque lancement. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const num = (value: unknown): number => Number(value);
type Layout = NonNullable<ObservedScreen["playlistLayouts"]>[number];

/** Recherche d'avant T80 (commit de base de T80), recopiée telle quelle. */
function oldRecreated(expected: ExpectedScreen, observed: ObservedScreen): Layout | undefined {
  const ownEventIds = new Set([
    ...expected.campaigns.flatMap((c) => c.recordedEventIds),
    ...expected.express.flatMap((x) => (x.xiboEventId === null ? [] : [x.xiboEventId])),
  ]);
  const events =
    observed.events?.filter((e) =>
      e.displayGroupIds === null
        ? ownEventIds.has(num(e.eventId)) || (e.campaignId !== null && num(e.campaignId) === expected.layoutCampaignId)
        : e.displayGroupIds.includes(expected.displayGroupId),
    ) ?? null;
  if (events === null) return undefined;
  const isAlways = (e: ObservedEvent) =>
    num(e.eventTypeId) === 1 &&
    ((observed.alwaysDayPartId !== null && num(e.dayPartId) === observed.alwaysDayPartId) || num(e.isAlways) === 1) &&
    num(e.isPriority) === 0 &&
    (e.displayGroupIds === null || e.displayGroupIds.every((g) => g === expected.displayGroupId));
  const always = events.filter(isAlways).sort((a, b) => a.eventId - b.eventId);
  let own = always.find((e) => num(e.campaignId) === expected.layoutCampaignId);
  if (!own) {
    const layouts = observed.playlistLayouts ?? [];
    const campaignIds = new Set(layouts.filter((l) => l.own).map((l) => l.campaignId));
    own = always.find((e) => e.campaignId !== null && campaignIds.has(num(e.campaignId)));
  }
  return expected.clientActive !== false && own !== undefined && num(own.campaignId) !== expected.layoutCampaignId
    ? (observed.playlistLayouts ?? []).find((l) => l.own && l.campaignId !== null && num(l.campaignId) === num(own!.campaignId))
    : undefined;
}

function draw(rnd: () => number) {
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(rnd() * values.length)]!;
  // Numéros de campagne : enregistré (31), recréés (51, 52), à la main (61), et valeurs piégées.
  const campaign = () => pick([31, 51, 52, 61, null, "51", "31", 51.5, -0, 0] as const) as unknown as number | null;
  const expected: ExpectedScreen = {
    screenId: "s1", clientId: "c1", screenName: "Vitrine", clientName: "Le Comptoir", xiboDisplayId: 1,
    displayGroupId: 10, playlistId: 20, layoutId: 30, layoutCampaignId: 31, publishedItems: [],
    campaigns: [], express: [], knownEventIds: [], eventsSyncInProgress: false,
    ...(rnd() < 0.15 ? { clientActive: false } : rnd() < 0.5 ? { clientActive: true } : {}),
  } as ExpectedScreen;
  const events: ObservedEvent[] = Array.from({ length: Math.floor(rnd() * 5) }, (_, i) => ({
    eventId: pick([40, 41, 42, 43, 44]) + i * 10,
    eventTypeId: pick([1, 1, 1, "1", 2]),
    campaignId: campaign(),
    dayPartId: pick([2, 2, "2", 3]),
    isAlways: pick([0, 1, 1]),
    isPriority: pick([0, 0, 0, "0", 1]),
    displayGroupIds: pick([[10], [10], [10, 10], [99], [10, 99], null]),
  })) as unknown as ObservedEvent[];
  const layouts: Layout[] | undefined =
    rnd() < 0.1
      ? undefined
      : Array.from({ length: Math.floor(rnd() * 4) }, () => ({
          campaignId: campaign(),
          own: rnd() < 0.6,
          ...(rnd() < 0.8 ? { layoutId: pick([50, 51, 60, Number.NaN, 2.5]) } : {}),
        }));
  const observed: ObservedScreen = {
    displayGroupFound: true, displayInGroup: true, playlistWidgets: [], layoutFound: false,
    playlistLayouts: layouts, events: rnd() < 0.05 ? null : events, alwaysDayPartId: pick([2, 2, null]),
  };
  return { expected, observed };
}

describe("QA T80 — findAlways factorisé : même écart « mise en page introuvable » qu'avant", () => {
  it("5 000 écrans tirés au hasard : message et détails identiques à l'oracle d'avant T80", () => {
    const rnd = random(80);
    let showing = 0;
    for (let i = 0; i < 5_000; i++) {
      const { expected, observed } = draw(rnd);
      const drift = compareScreen(expected, observed).drifts.find((d) => d.kind === "layout_missing");
      expect(drift, `tirage ${i}`).toBeDefined();
      const recreated = oldRecreated(expected, observed);
      if (recreated) {
        showing++;
        const id = recreated.layoutId !== undefined && Number.isInteger(recreated.layoutId) ? recreated.layoutId : null;
        expect(drift!.details, `tirage ${i} : ${JSON.stringify({ expected, observed })}`).toEqual({
          layoutId: 30,
          stillShowing: 1,
          ...(id !== null ? { recreatedLayoutId: id } : {}),
        });
        expect(drift!.message).toContain(id !== null ? `(layout n° ${id}, campagne Xibo n° ` : "(campagne Xibo n° ");
      } else {
        expect(drift!.details, `tirage ${i} : ${JSON.stringify({ expected, observed })}`).toEqual({ layoutId: 30 });
        expect(drift!.message).not.toContain("recréée");
      }
    }
    // Le tirage couvre bien les deux cas.
    expect(showing).toBeGreaterThan(50);
    expect(showing).toBeLessThan(4_800);
  });

  it("deux mises en page de l'écran sur la même campagne : la première de la liste est citée, comme avant", () => {
    const { expected, observed } = draw(random(1));
    const o: ObservedScreen = {
      ...observed,
      events: [{ eventId: 40, eventTypeId: 1, campaignId: 51, dayPartId: 2, isAlways: 1, isPriority: 0, displayGroupIds: [10] }] as unknown as ObservedEvent[],
      alwaysDayPartId: 2,
      playlistLayouts: [
        { campaignId: 51, own: false, layoutId: 70 },
        { campaignId: 51, own: true, layoutId: 71 },
        { campaignId: 51, own: true, layoutId: 72 },
      ],
    };
    const e = { ...expected, clientActive: true } as ExpectedScreen;
    const drift = compareScreen(e, o).drifts.find((d) => d.kind === "layout_missing")!;
    expect(drift.details).toEqual({ layoutId: 30, stillShowing: 1, recreatedLayoutId: 71 });
  });
});
