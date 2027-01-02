// T13a : comparaison pure base ↔ Xibo (chaque type d'écart, aucun écart quand
// tout est conforme, portées sautées pendant une tâche en cours).
import { describe, expect, it } from "vitest";
import {
  compareScreen,
  isScopeSkipped,
  type ExpectedScreen,
  type ObservedEvent,
  type ObservedScreen,
} from "./reconcile-compare";

const ALWAYS = 2;

function expected(over: Partial<ExpectedScreen> = {}): ExpectedScreen {
  return {
    screenId: "s1",
    clientId: "c1",
    screenName: "Vitrine",
    clientName: "Le Comptoir",
    xiboDisplayId: 1,
    displayGroupId: 10,
    playlistId: 20,
    layoutId: 30,
    layoutCampaignId: 31,
    publishedItems: [
      { xiboMediaId: 100, mediaName: "Promo" },
      { xiboMediaId: 101, mediaName: "Menu" },
    ],
    campaigns: [
      {
        campaignId: "camp1",
        name: "Soldes",
        expected: true,
        syncInProgress: false,
        lastSyncSucceeded: true,
        recordedEventIds: [41],
      },
    ],
    express: [{ broadcastId: "exp1", mediaName: "Flash", expected: true, syncInProgress: false, xiboEventId: 42 }],
    knownEventIds: [41, 42],
    eventsSyncInProgress: false,
    ...over,
  };
}

const event = (over: Partial<ObservedEvent> & { eventId: number }): ObservedEvent => ({
  eventTypeId: 5,
  campaignId: 999,
  dayPartId: 1,
  isAlways: 0,
  isPriority: 0,
  displayGroupIds: [10],
  ...over,
});

const alwaysEvent = event({ eventId: 40, eventTypeId: 1, campaignId: 31, dayPartId: ALWAYS, isAlways: 1 });

function observed(over: Partial<ObservedScreen> = {}): ObservedScreen {
  return {
    displayGroupFound: true,
    displayInGroup: true,
    playlistWidgets: [
      { widgetId: 200, mediaIds: [100] },
      { widgetId: 201, mediaIds: [101] },
    ],
    layoutFound: true,
    events: [
      alwaysEvent,
      event({ eventId: 41, campaignId: 500 }),
      event({ eventId: 42, eventTypeId: 1, campaignId: 600, isPriority: 10 }),
    ],
    alwaysDayPartId: ALWAYS,
    ...over,
  };
}

const kinds = (r: ReturnType<typeof compareScreen>) => r.drifts.map((d) => d.key);

describe("compareScreen", () => {
  it("tout est conforme : aucun écart, rien de sauté", () => {
    expect(compareScreen(expected(), observed())).toEqual({ drifts: [], skipped: [] });
  });

  it("rien de publié et playlist vide, seulement l'événement « toujours » : aucun écart", () => {
    const r = compareScreen(
      expected({ publishedItems: [], campaigns: [], express: [], knownEventIds: [] }),
      observed({ playlistWidgets: [], events: [alwaysEvent] }),
    );
    expect(r.drifts).toEqual([]);
  });

  it("objets dédiés absents : groupe, playlist, layout (un écart chacun, messages en français)", () => {
    const r = compareScreen(
      expected(),
      observed({ displayGroupFound: false, displayInGroup: null, events: null, playlistWidgets: null, layoutFound: false }),
    );
    expect(kinds(r)).toEqual(["display_group_missing", "playlist_missing", "layout_missing"]);
    // Planning non lu (groupe absent) et playlist absente : ces portées ne sont pas vérifiées.
    expect(r.skipped).toEqual(["widgets", "events"]);
    for (const d of r.drifts) {
      expect(d.message).toMatch(/^Écran « Vitrine » \(client « Le Comptoir », écran Xibo n° 1\)\u00a0: /);
      expect(d.scope).toBe("objects");
    }
    expect(r.drifts[0]!.message).toContain("groupe d'écrans dédié n° 10");
    expect(r.drifts[1]!.message).toContain("playlist dédiée n° 20");
    expect(r.drifts[2]!.message).toContain("layout n° 30");
  });

  it("écran sorti de son groupe dédié", () => {
    const r = compareScreen(expected(), observed({ displayInGroup: false }));
    expect(kinds(r)).toEqual(["display_not_in_group"]);
  });

  it("événement « toujours » absent", () => {
    const r = compareScreen(expected(), observed({ events: observed().events!.filter((e) => e.eventId !== 40) }));
    expect(kinds(r)).toEqual(["always_event_missing"]);
    expect(r.drifts[0]!.scope).toBe("events:always");
  });

  it("événement « toujours » reconnu par isAlways même si le créneau n'a pas été trouvé", () => {
    expect(compareScreen(expected(), observed({ alwaysDayPartId: null })).drifts).toEqual([]);
  });

  it("un événement « toujours » prioritaire ou visant d'autres groupes n'est pas celui de l'écran", () => {
    const others = observed().events!.filter((e) => e.eventId !== 40);
    const r1 = compareScreen(expected(), observed({ events: [...others, { ...alwaysEvent, isPriority: 1 }] }));
    expect(kinds(r1)).toEqual(["always_event_missing", "orphan_event:40"]);
    const r2 = compareScreen(expected(), observed({ events: [...others, { ...alwaysEvent, displayGroupIds: [10, 11] }] }));
    expect(kinds(r2)).toEqual(["always_event_missing", "orphan_event:40"]);
  });

  it("widgets : manquant (par média) et en trop (par widget)", () => {
    const r = compareScreen(
      expected(),
      observed({
        playlistWidgets: [
          { widgetId: 200, mediaIds: [100] },
          { widgetId: 205, mediaIds: [777] },
          { widgetId: 206, mediaIds: [] },
        ],
      }),
    );
    expect(kinds(r)).toEqual(["widget_extra:205", "widget_extra:206", "widget_missing:101"]);
    expect(r.drifts.every((d) => d.scope === "widgets")).toBe(true);
    expect(r.drifts[2]!.message).toContain("« Menu »");
    expect(r.drifts[0]!.details).toMatchObject({ widgetId: 205, xiboMediaId: 777 });
  });

  it("widgets : un média publié deux fois et présent une seule fois manque une fois ; l'ordre ne compte pas", () => {
    const twice = expected({
      publishedItems: [
        { xiboMediaId: 100, mediaName: "Promo" },
        { xiboMediaId: 101, mediaName: "Menu" },
        { xiboMediaId: 100, mediaName: "Promo" },
      ],
    });
    const r = compareScreen(twice, observed());
    expect(kinds(r)).toEqual(["widget_missing:100"]);
    expect(r.drifts[0]!.details).toMatchObject({ missing: 1 });
    expect(r.drifts[0]!.message).toContain("(1 sur 2)");
    const reordered = observed({
      playlistWidgets: [
        { widgetId: 300, mediaIds: [101] },
        { widgetId: 301, mediaIds: [100] },
        { widgetId: 302, mediaIds: [100] },
      ],
    });
    expect(compareScreen(twice, reordered).drifts).toEqual([]);
    // Un widget en double (même média publié une fois) est en trop.
    expect(kinds(compareScreen(expected(), reordered))).toEqual(["widget_extra:302"]);
  });

  it("publication en cours / contenu publié inconnu : aucun écart de widget, portée « widgets » sautée", () => {
    const r = compareScreen(expected({ publishedItems: null }), observed({ playlistWidgets: [{ widgetId: 1, mediaIds: [5] }] }));
    expect(r.drifts).toEqual([]);
    expect(r.skipped).toEqual(["widgets"]);
  });

  it("campagne active : son événement enregistré absent de Xibo → écart", () => {
    const r = compareScreen(expected(), observed({ events: observed().events!.filter((e) => e.eventId !== 41) }));
    expect(kinds(r)).toEqual(["campaign_event_missing:camp1"]);
    expect(r.drifts[0]!.scope).toBe("events:campaign:camp1");
    expect(r.drifts[0]!.message).toContain("« Soldes »");
  });

  it("campagne active sans événement enregistré : écart seulement si sa dernière synchro a réussi", () => {
    const camp = expected().campaigns[0]!;
    const without = observed({ events: observed().events!.filter((e) => e.eventId !== 41) });
    const ok = expected({ campaigns: [{ ...camp, recordedEventIds: [] }], knownEventIds: [42] });
    expect(kinds(compareScreen(ok, without))).toEqual(["campaign_event_missing:camp1"]);
    const failed = expected({ campaigns: [{ ...camp, recordedEventIds: [], lastSyncSucceeded: false }], knownEventIds: [42] });
    expect(compareScreen(failed, without).drifts).toEqual([]);
  });

  it("T51 : dernière mise à jour en échec → partie sautée (jamais « aucun écart »)", () => {
    const camp = { ...expected().campaigns[0]!, lastSyncSucceeded: false };
    const without = observed({ events: observed().events!.filter((e) => e.eventId !== 41) });
    // Passage jamais enregistré : toute la campagne est sautée.
    const unknown = compareScreen(expected({ campaigns: [{ ...camp, recordedEventIds: [] }], knownEventIds: [42] }), without);
    expect(unknown).toEqual({ drifts: [], skipped: ["events:campaign:camp1"] });
    // Passage trouvé : présence vérifiée (une alerte « absent » peut se fermer), contenu et horaires non vérifiés.
    const found = compareScreen(expected({ campaigns: [camp] }), observed());
    expect(found).toEqual({ drifts: [], skipped: ["events:campaign:camp1:update"] });
    expect(isScopeSkipped("events:campaign:camp1", found.skipped)).toBe(false);
    // Passage enregistré absent : l'écart est toujours signalé.
    expect(kinds(compareScreen(expected({ campaigns: [camp] }), without))).toEqual(["campaign_event_missing:camp1"]);
    // En pause : rien d'attendu, rien de sauté. Mise à jour réussie : rien de sauté.
    expect(compareScreen(expected({ campaigns: [{ ...camp, expected: false }] }), observed()).skipped).toEqual([]);
    expect(compareScreen(expected(), observed()).skipped).toEqual([]);
  });

  it("campagne en pause (ou en suppression) : rien d'attendu ; son événement encore présent n'est pas orphelin", () => {
    const camp = expected().campaigns[0]!;
    const paused = expected({ campaigns: [{ ...camp, expected: false }] });
    expect(compareScreen(paused, observed({ events: observed().events!.filter((e) => e.eventId !== 41) })).drifts).toEqual([]);
    expect(compareScreen(paused, observed()).drifts).toEqual([]);
  });

  it("synchro de campagne en cours : aucun écart pour elle, portée sautée, orphelins pas cherchés", () => {
    const camp = expected().campaigns[0]!;
    const syncing = expected({ campaigns: [{ ...camp, syncInProgress: true }], eventsSyncInProgress: true });
    const r = compareScreen(
      syncing,
      observed({ events: [...observed().events!.filter((e) => e.eventId !== 41), event({ eventId: 77 })] }),
    );
    expect(r.drifts).toEqual([]);
    expect(r.skipped).toEqual(["events:campaign:camp1", "events:orphans"]);
  });

  it("diffusion express en cours : événement absent → écart ; terminée ou synchro en cours → rien", () => {
    const without = observed({ events: observed().events!.filter((e) => e.eventId !== 42) });
    const r = compareScreen(expected(), without);
    expect(kinds(r)).toEqual(["express_event_missing:exp1"]);
    expect(r.drifts[0]!.message).toContain("« Flash »");
    const x = expected().express[0]!;
    expect(compareScreen(expected({ express: [{ ...x, expected: false }] }), without).drifts).toEqual([]);
    const syncing = compareScreen(expected({ express: [{ ...x, syncInProgress: true }], eventsSyncInProgress: true }), without);
    expect(syncing.drifts).toEqual([]);
    expect(syncing.skipped).toContain("events:express:exp1");
  });

  it("événement orphelin : présent sur le groupe dédié, inconnu de la base", () => {
    const r = compareScreen(expected(), observed({ events: [...observed().events!, event({ eventId: 77, campaignId: 8, isPriority: 5 })] }));
    expect(kinds(r)).toEqual(["orphan_event:77"]);
    expect(r.drifts[0]!.message).toContain("l'événement n° 77");
    expect(r.drifts[0]!.message).toContain("prioritaire 5");
    expect(r.drifts[0]!.scope).toBe("events:orphans");
  });

  it("un événement connu d'une diffusion terminée (retrait pas encore fait) n'est pas orphelin", () => {
    const x = expected().express[0]!;
    expect(compareScreen(expected({ express: [{ ...x, expected: false }] }), observed()).drifts).toEqual([]);
  });

  it("un événement qui ne vise pas le groupe (filtre ignoré par Xibo) est écarté", () => {
    const r = compareScreen(expected(), observed({ events: [...observed().events!, event({ eventId: 88, displayGroupIds: [99] })] }));
    expect(r.drifts).toEqual([]);
  });

  it("deux événements « toujours » : le plus petit est celui de l'écran, l'autre est orphelin", () => {
    const r = compareScreen(expected(), observed({ events: [...observed().events!, { ...alwaysEvent, eventId: 45 }] }));
    expect(kinds(r)).toEqual(["orphan_event:45"]);
  });

  it("clés stables : même entrée, même sortie", () => {
    const input = observed({ displayInGroup: false, playlistWidgets: [{ widgetId: 9, mediaIds: [1] }] });
    expect(compareScreen(expected(), input)).toEqual(compareScreen(expected(), input));
  });

  it("isScopeSkipped : par préfixe hiérarchique", () => {
    expect(isScopeSkipped("events:campaign:x", ["events"])).toBe(true);
    expect(isScopeSkipped("events:campaign:x", ["events:campaign:x"])).toBe(true);
    expect(isScopeSkipped("events:campaign:xy", ["events:campaign:x"])).toBe(false);
    expect(isScopeSkipped("widgets", ["events"])).toBe(false);
    expect(isScopeSkipped("objects", [])).toBe(false);
  });
});
