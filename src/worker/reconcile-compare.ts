// Réconciliation base ↔ Xibo (T13a) : comparaison PURE, sans base ni réseau.
//
// Entrée : ce que notre base attend pour UN écran attribué et préparé
// (`ExpectedScreen`) et ce que Xibo contient (`ObservedScreen`, lu en GET
// seulement). Sortie : la liste des écarts typés, chacun avec une clé stable
// (dédoublonnage des alertes) et une « portée » (scope).
//
// Portées : un écart n'est cherché que si l'état attendu est stable. Pendant
// une publication, une préparation ou une synchro de campagne / diffusion
// express en cours ou à faire, la portée concernée est SAUTÉE (`skipped`) :
// aucun écart n'y est signalé, et les alertes déjà ouvertes sur cette portée
// ne sont ni ouvertes ni fermées. Même chose pour une campagne active dont la
// dernière mise à jour a échoué (T51), et pour une campagne plus attendue (en
// pause, terminée, retirée de l'écran) dont la dernière mise à jour a échoué :
// elle passe peut-être encore, elle est nommée (T103). Portées (hiérarchiques,
// sautées par préfixe) :
//   objects                       objets dédiés de l'écran
//   widgets                       contenu publié de la playlist dédiée
//   events                        tout le planning du groupe dédié
//   events:always                 événement « toujours » de l'écran
//   events:campaign:<id>          passage d'une campagne sur l'écran
//   events:campaign:<id>:update   ce passage est-il à jour ? (jamais d'écart : seulement
//                                 sautée, quand la dernière mise à jour a échoué, T51, T103)
//   events:express:<id>           diffusion express sur l'écran
//   events:orphans                événements inconnus de notre base
//
// Ce qui n'est PAS attendu : campagne en pause ou en cours de suppression,
// diffusion express terminée, annulée, en échec ou dont l'écran a été repris
// par une diffusion plus récente. Leurs événements encore présents (retrait
// pas encore fait) ne sont pas non plus des orphelins : ils sont connus.

/** Type d'événement Xibo (même valeur que XIBO_EVENT_TYPE.layout du client Xibo). */
const LAYOUT_EVENT_TYPE = 1;

export type DriftKind =
  | "display_group_missing"
  | "display_not_in_group"
  | "playlist_missing"
  | "layout_missing"
  | "always_event_missing"
  | "widget_missing"
  | "widget_extra"
  | "campaign_event_missing"
  | "express_event_missing"
  | "orphan_event"
  /** T32 : client désactivé, mais une diffusion (liste, campagne, express) est encore au planning de l'écran. */
  | "inactive_client_still_showing";

export interface Drift {
  kind: DriftKind;
  /** Clé stable dans l'écran (`<kind>:<référence>`) : même écart = même clé. */
  key: string;
  /** Portée de l'écart (voir l'en-tête). */
  scope: string;
  /** Texte en français pour l'équipe Tevee (jamais montré à un client). */
  message: string;
  /** Références techniques (numéros Xibo, identifiants de notre base). */
  details: Record<string, string | number>;
}

export interface ExpectedPublishedItem {
  xiboMediaId: number;
  mediaName: string;
  /**
   * T19a : autre média Xibo accepté pour cet élément (version longue d'une
   * vidéo seule dans la liste). Un widget de l'un ou de l'autre n'est pas un écart.
   */
  loopXiboMediaId?: number | null;
}

export interface ExpectedCampaign {
  campaignId: string;
  name: string;
  /** Active, pas en cours de suppression, et vise cet écran. */
  expected: boolean;
  /** Tâche `sync_campaign` en cours ou à faire pour cette campagne. */
  syncInProgress: boolean;
  /** La dernière tâche `sync_campaign` de cette campagne a réussi. */
  lastSyncSucceeded: boolean;
  /**
   * T103 : la dernière tâche `sync_campaign` de cette campagne a échoué (faux
   * sans aucune tâche). Absent = faux.
   */
  lastSyncFailed?: boolean;
  /** Événements Xibo enregistrés pour cette campagne sur le groupe dédié de l'écran. */
  recordedEventIds: number[];
}

export interface ExpectedExpress {
  broadcastId: string;
  mediaName: string;
  /** En attente ou en cours, fin pas passée, écran pas repris, événement enregistré. */
  expected: boolean;
  /** Tâche `sync_express` en cours ou à faire pour cette diffusion. */
  syncInProgress: boolean;
  xiboEventId: number | null;
}

export interface ExpectedScreen {
  screenId: string;
  /** Client actuel de l'écran (les alertes lui sont rattachées, réservées à l'équipe Tevee). */
  clientId: string;
  screenName: string;
  clientName: string;
  xiboDisplayId: number;
  displayGroupId: number;
  playlistId: number;
  layoutId: number;
  /** Campagne propre au layout de l'écran (visée par l'événement « toujours »). */
  layoutCampaignId: number;
  /**
   * Contenu publié (dans l'ordre) ; `null` = inconnu (publication en cours ou
   * en échec après le dernier envoi, média introuvable) : portée `widgets` sautée.
   */
  publishedItems: ExpectedPublishedItem[] | null;
  campaigns: ExpectedCampaign[];
  express: ExpectedExpress[];
  /** Tous les événements Xibo enregistrés pour le client de l'écran (campagnes et diffusions). */
  knownEventIds: number[];
  /** Une tâche `sync_campaign` ou `sync_express` du client est en cours ou à faire. */
  eventsSyncInProgress: boolean;
  /**
   * T32 : faux si le client est désactivé (tout est coupé sur ses écrans) :
   * l'événement « toujours », les campagnes et la diffusion express ne sont
   * plus attendus. Absent = client actif.
   */
  clientActive?: boolean;
}

export interface ObservedWidget {
  widgetId: number;
  mediaIds: number[];
}

export interface ObservedEvent {
  eventId: number;
  eventTypeId: number;
  campaignId: number | null;
  dayPartId: number;
  isAlways: number | null;
  isPriority: number;
  /** Groupes visés d'après Xibo ; `null` = non renvoyés. */
  displayGroupIds: number[] | null;
}

export interface ObservedScreen {
  displayGroupFound: boolean;
  /** L'écran fait partie du groupe dédié ; `null` = non lu (groupe absent). */
  displayInGroup: boolean | null;
  /** Widgets de la playlist dédiée ; `null` = playlist absente. */
  playlistWidgets: ObservedWidget[] | null;
  layoutFound: boolean;
  /**
   * T77a : mises en page qui diffusent réellement la playlist dédiée (rapport
   * d'utilisation de Xibo). `own` : celle de l'écran (numéro enregistré ou nom
   * stable, règle T76) ; sinon, faite à la main. Absent = non lu.
   */
  playlistLayouts?: { campaignId: number | null; own: boolean; layoutId?: number }[];
  /** Événements qui visent le groupe dédié ; `null` = non lus (groupe absent). */
  events: ObservedEvent[] | null;
  /** Créneau « Always » de Xibo ; `null` = introuvable. */
  alwaysDayPartId: number | null;
}

export interface ScreenComparison {
  drifts: Drift[];
  /** Portées non vérifiées cette fois (préfixes). */
  skipped: string[];
  /**
   * T103 : noms des campagnes plus attendues sur l'écran (en pause, terminées,
   * retirées) dont la dernière mise à jour a échoué : elles passent peut-être
   * encore. Ordre alphabétique, sans doublon ; absent s'il n'y en a aucune.
   */
  stoppedCampaigns?: string[];
}

/** Vrai si la portée est sautée (égale à un préfixe sauté, ou en dessous). */
export function isScopeSkipped(scope: string, skipped: readonly string[]): boolean {
  return skipped.some((s) => scope === s || scope.startsWith(`${s}:`));
}

const num = (value: unknown): number => Number(value);

/**
 * Événement de la forme « toujours », sur cet écran seulement (même règle que la
 * préparation T06a). Sa campagne reste à vérifier : c'est elle qui dit s'il est à l'écran.
 */
function isAlwaysEvent(e: ObservedEvent, expected: ExpectedScreen, alwaysDayPartId: number | null): boolean {
  return (
    num(e.eventTypeId) === LAYOUT_EVENT_TYPE &&
    ((alwaysDayPartId !== null && num(e.dayPartId) === alwaysDayPartId) || num(e.isAlways) === 1) &&
    num(e.isPriority) === 0 &&
    (e.displayGroupIds === null || e.displayGroupIds.every((g) => g === expected.displayGroupId))
  );
}

type PlaylistLayout = NonNullable<ObservedScreen["playlistLayouts"]>[number];

interface AlwaysEvents {
  /** L'événement « toujours » de l'écran. */
  own?: ObservedEvent;
  /**
   * T79a : mise en page recréée de l'écran dont la campagne porte `own`
   * (absente quand `own` est celui de la campagne enregistrée).
   */
  recreated?: PlaylistLayout;
  /** T77a : un événement posé à la main, inconnu de l'application, diffuse quand même la liste de l'écran. */
  byHand?: ObservedEvent;
  /** T77a : un événement de cette forme est peut-être celui de l'écran, Xibo ne dit pas lequel. */
  unsure: boolean;
}

/**
 * Cherche l'événement « toujours » de l'écran : campagne enregistrée d'abord ;
 * s'il manque, celui d'une mise en page recréée qui diffuse réellement sa
 * playlist (T77a, même idée que T76 dans la préparation), avec cette mise en
 * page (T79a). `events` : ceux qui visent le groupe de l'écran, jamais ceux
 * d'un autre.
 */
function findAlways(events: ObservedEvent[], expected: ExpectedScreen, observed: ObservedScreen): AlwaysEvents {
  const always = events.filter((e) => isAlwaysEvent(e, expected, observed.alwaysDayPartId)).sort((a, b) => a.eventId - b.eventId);
  const saved = always.find((e) => num(e.campaignId) === expected.layoutCampaignId);
  if (saved) return { own: saved, unsure: false };
  const layouts = observed.playlistLayouts ?? [];
  /** Premier événement (par numéro) diffusé par une de ces mises en page, et la première mise en page qui le diffuse. */
  const shows = (own: boolean): { event: ObservedEvent; layout: PlaylistLayout } | undefined => {
    const byCampaign = new Map<number | null, PlaylistLayout>();
    for (const l of layouts) if (l.own === own && !byCampaign.has(l.campaignId)) byCampaign.set(l.campaignId, l);
    for (const event of always) {
      const layout = event.campaignId === null ? undefined : byCampaign.get(num(event.campaignId));
      if (layout) return { event, layout };
    }
    return undefined;
  };
  const unreadable = (id: number | null) => id === null || !Number.isInteger(id);
  const mine = shows(true);
  const own = mine?.event;
  const byHand = own ? undefined : shows(false)?.event;
  return {
    own,
    ...(mine ? { recreated: mine.layout } : {}),
    byHand,
    unsure:
      !own && !byHand && always.length > 0 && layouts.length > 0 &&
      (always.some((e) => unreadable(e.campaignId)) || layouts.some((l) => unreadable(l.campaignId))),
  };
}

/**
 * Compare l'attendu et l'observé pour un écran. Fonction pure : même entrée,
 * même sortie (écarts dans un ordre stable).
 */
export function compareScreen(expected: ExpectedScreen, observed: ObservedScreen): ScreenComparison {
  const drifts: Drift[] = [];
  const skipped: string[] = [];
  const head = `Écran « ${expected.screenName} » (client « ${expected.clientName} », écran Xibo n° ${expected.xiboDisplayId})`;
  const add = (kind: DriftKind, ref: string, scope: string, message: string, details: Drift["details"] = {}) =>
    drifts.push({ kind, key: ref ? `${kind}:${ref}` : kind, scope, message: `${head}\u00a0: ${message}`, details });

  // 1. Objets dédiés de l'écran.
  if (!observed.displayGroupFound) {
    add(
      "display_group_missing",
      "",
      "objects",
      `le groupe d'écrans dédié n° ${expected.displayGroupId} est introuvable dans Xibo\u00a0: l'écran ne reçoit plus son planning. Relancer la préparation de l'écran.`,
      { displayGroupId: expected.displayGroupId },
    );
  } else if (observed.displayInGroup === false) {
    add(
      "display_not_in_group",
      "",
      "objects",
      `l'écran ne fait plus partie de son groupe d'écrans dédié n° ${expected.displayGroupId}\u00a0: il ne reçoit plus son planning. Relancer la préparation de l'écran.`,
      { displayGroupId: expected.displayGroupId },
    );
  }
  if (observed.playlistWidgets === null) {
    add(
      "playlist_missing",
      "",
      "objects",
      `la playlist dédiée n° ${expected.playlistId} est introuvable dans Xibo. Relancer la préparation de l'écran, puis republier son contenu.`,
      { playlistId: expected.playlistId },
    );
  }
  // Événements de l'écran (null : planning non lu, groupe absent). T29 : un
  // événement sans groupes d'écrans lisibles n'est rattaché à cet écran que
  // s'il porte un identifiant que notre base connaît pour lui (événement d'une
  // campagne ou d'une diffusion express de l'écran, ou campagne propre de son
  // layout). Sinon (GET /schedule qui ignorerait ses filtres : événement d'un
  // autre client), il est ignoré : jamais d'« événement inconnu ».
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
  const always = events === null ? null : findAlways(events, expected, observed);

  if (!observed.layoutFound) {
    // T79a : mise en page recréée (T76/T77a) qui diffuse la liste avec son
    // événement « toujours » : l'écran diffuse quand même, mais les numéros
    // enregistrés sont faux. Reste un écart à corriger.
    const recreated = expected.clientActive !== false ? always?.recreated : undefined;
    if (recreated) {
      const recreatedLayoutId = recreated.layoutId !== undefined && Number.isInteger(recreated.layoutId) ? recreated.layoutId : null;
      add(
        "layout_missing",
        "",
        "objects",
        `la mise en page plein écran enregistrée (layout n° ${expected.layoutId}) est introuvable dans Xibo, mais l'écran diffuse quand même sa liste avec une mise en page recréée (${recreatedLayoutId !== null ? `layout n° ${recreatedLayoutId}, ` : ""}campagne Xibo n° ${num(always!.own!.campaignId)}). Relancer la préparation de l'écran pour réenregistrer ses numéros.`,
        { layoutId: expected.layoutId, stillShowing: 1, ...(recreatedLayoutId !== null ? { recreatedLayoutId } : {}) },
      );
    } else {
      add(
        "layout_missing",
        "",
        "objects",
        `la mise en page plein écran (layout n° ${expected.layoutId}) est introuvable dans Xibo. Relancer la préparation de l'écran.`,
        { layoutId: expected.layoutId },
      );
    }
  }

  // 2. Contenu publié de la playlist dédiée (comparé par média, nombre d'occurrences compris).
  if (expected.publishedItems === null || observed.playlistWidgets === null) {
    // Contenu attendu inconnu, ou playlist absente (déjà signalée) : rien à comparer.
    skipped.push("widgets");
  } else {
    const wanted = new Map<number, { name: string; count: number }>();
    for (const item of expected.publishedItems) {
      const entry = wanted.get(item.xiboMediaId) ?? { name: item.mediaName, count: 0 };
      entry.count++;
      wanted.set(item.xiboMediaId, entry);
    }
    const remaining = new Map([...wanted].map(([id, w]) => [id, w.count]));
    // T19a : la version longue compte comme le média d'origine.
    const alias = new Map<number, number>();
    for (const item of expected.publishedItems) {
      if (item.loopXiboMediaId != null && !wanted.has(item.loopXiboMediaId)) alias.set(item.loopXiboMediaId, item.xiboMediaId);
    }
    const widgets = [...observed.playlistWidgets].sort((a, b) => a.widgetId - b.widgetId);
    for (const widget of widgets) {
      const mediaIds = widget.mediaIds.map(num);
      const match = mediaIds.map((id) => alias.get(id) ?? id).find((id) => (remaining.get(id) ?? 0) > 0);
      if (match !== undefined) {
        remaining.set(match, remaining.get(match)! - 1);
        continue;
      }
      add(
        "widget_extra",
        String(widget.widgetId),
        "widgets",
        `la playlist dédiée n° ${expected.playlistId} contient un élément que Tevee Screens n'a pas publié (widget n° ${widget.widgetId}${mediaIds.length > 0 ? `, média Xibo n° ${mediaIds.join(", ")}` : ", sans média"}). Le retirer dans Xibo, ou republier l'écran.`,
        { playlistId: expected.playlistId, widgetId: widget.widgetId, ...(mediaIds.length > 0 ? { xiboMediaId: mediaIds[0]! } : {}) },
      );
    }
    for (const [xiboMediaId, left] of [...remaining].sort((a, b) => a[0] - b[0])) {
      if (left <= 0) continue;
      const w = wanted.get(xiboMediaId)!;
      add(
        "widget_missing",
        String(xiboMediaId),
        "widgets",
        `le média « ${w.name} » (média Xibo n° ${xiboMediaId}), publié sur cet écran, manque dans la playlist dédiée n° ${expected.playlistId}${w.count > 1 ? ` (${left} sur ${w.count})` : ""}. Republier l'écran.`,
        { playlistId: expected.playlistId, xiboMediaId, missing: left, expectedCount: w.count, mediaName: w.name },
      );
    }
  }

  // 3. Planning du groupe dédié (événements de l'écran : voir plus haut).
  if (events === null || always === null) {
    // Groupe absent : déjà signalé ; le planning n'a pas pu être lu.
    skipped.push("events");
    return { drifts, skipped };
  }
  const present = new Set(events.map((e) => num(e.eventId)));

  if (always.unsure) skipped.push("events:always");
  // T32 : client désactivé → la diffusion permanente est retirée exprès.
  else if (!always.own && !always.byHand && expected.clientActive !== false) {
    add(
      "always_event_missing",
      "",
      "events:always",
      `la diffusion permanente (événement « toujours » du layout n° ${expected.layoutId}) est absente du planning du groupe d'écrans n° ${expected.displayGroupId}\u00a0: l'écran n'affiche plus sa liste. Relancer la préparation de l'écran.`,
      { displayGroupId: expected.displayGroupId, layoutId: expected.layoutId },
    );
  }
  // T32 : client désactivé → rien ne doit rester au planning de ses écrans.
  const inactive = expected.clientActive === false;
  // Posé à la main : signalé comme inconnu (plus bas), ou comme encore présent si le client est désactivé.
  const ownAlways = (always.own ?? (inactive ? always.byHand : undefined))?.eventId;
  const stillShowing = (ref: string, scope: string, what: string, details: Drift["details"]) =>
    add(
      "inactive_client_still_showing",
      ref,
      scope,
      `client désactivé, diffusion encore présente\u00a0: ${what} est encore au planning du groupe d'écrans n° ${expected.displayGroupId}. Vérifier la tâche d'arrêt (alerte)\u00a0; sinon, retirer l'événement dans Xibo.`,
      { displayGroupId: expected.displayGroupId, ...details },
    );
  if (inactive && ownAlways !== undefined) {
    stillShowing("always", "events:always", `la diffusion permanente (événement « toujours » n° ${num(ownAlways)})`, {
      eventId: num(ownAlways),
    });
  }

  const stopped: string[] = [];
  for (const c of expected.campaigns) {
    const scope = `events:campaign:${c.campaignId}`;
    if (c.syncInProgress) {
      skipped.push(scope);
      continue;
    }
    if (inactive) {
      const left = c.recordedEventIds.filter((id) => present.has(id));
      if (left.length > 0) {
        stillShowing(`campaign:${c.campaignId}`, scope, `le passage de la campagne « ${c.name} » (événement n° ${left.join(", ")})`, {
          campaignId: c.campaignId,
          campaignName: c.name,
          eventId: left[0]!,
        });
      }
      continue;
    }
    if (!c.expected) {
      // T103 : plus attendue, mais la mise à jour qui devait la retirer (ou la
      // changer) a échoué : jamais « aucun écart », la campagne est nommée.
      // Seule la sous-portée `:update` est sautée : les alertes de la campagne
      // se ferment comme avant.
      if (c.lastSyncFailed === true) {
        skipped.push(`${scope}:update`);
        stopped.push(c.name);
      }
      continue;
    }
    const missing =
      c.recordedEventIds.length > 0 ? !c.recordedEventIds.some((id) => present.has(id)) : c.lastSyncSucceeded;
    if (missing) {
      add(
        "campaign_event_missing",
        c.campaignId,
        scope,
        `la campagne « ${c.name} » est active mais son passage sur cet écran est absent du planning Xibo${c.recordedEventIds.length > 0 ? ` (événement n° ${c.recordedEventIds.join(", ")})` : ""}. Relancer la mise à jour de la campagne (pause puis reprise).`,
        {
          campaignId: c.campaignId,
          campaignName: c.name,
          ...(c.recordedEventIds.length > 0 ? { eventId: c.recordedEventIds[0]! } : {}),
        },
      );
    } else if (!c.lastSyncSucceeded) {
      // T51 : dernière mise à jour en échec → jamais « aucun écart ».
      // Passage jamais enregistré : présence inconnue, toute la campagne est sautée.
      // Passage trouvé : sa présence est vérifiée (une alerte « absent » se ferme),
      // mais pas ce qu'il diffuse ni ses horaires : seule cette partie est sautée.
      skipped.push(c.recordedEventIds.length > 0 ? `${scope}:update` : scope);
    }
  }

  for (const x of expected.express) {
    const scope = `events:express:${x.broadcastId}`;
    if (x.syncInProgress) {
      skipped.push(scope);
      continue;
    }
    if (inactive) {
      if (x.xiboEventId !== null && present.has(x.xiboEventId)) {
        stillShowing(`express:${x.broadcastId}`, scope, `la diffusion express « ${x.mediaName} » (événement n° ${x.xiboEventId})`, {
          broadcastId: x.broadcastId,
          eventId: x.xiboEventId,
          mediaName: x.mediaName,
        });
      }
      continue;
    }
    if (!x.expected || x.xiboEventId === null) continue;
    if (!present.has(x.xiboEventId)) {
      add(
        "express_event_missing",
        x.broadcastId,
        scope,
        `la diffusion express « ${x.mediaName} » est en cours chez nous mais son événement n° ${x.xiboEventId} est absent du planning Xibo de cet écran. Vérifier dans Xibo\u00a0; la relancer si besoin.`,
        { broadcastId: x.broadcastId, eventId: x.xiboEventId, mediaName: x.mediaName },
      );
    }
  }

  if (expected.eventsSyncInProgress) {
    skipped.push("events:orphans");
  } else {
    const known = new Set(expected.knownEventIds);
    for (const e of [...events].sort((a, b) => a.eventId - b.eventId)) {
      const eventId = num(e.eventId);
      if (eventId === ownAlways || known.has(eventId)) continue;
      add(
        "orphan_event",
        String(eventId),
        "events:orphans",
        `le planning Xibo du groupe d'écrans n° ${expected.displayGroupId} contient l'événement n° ${eventId} que Tevee Screens ne connaît pas (type ${num(e.eventTypeId)}, campagne Xibo n° ${e.campaignId ?? "aucune"}${num(e.isPriority) > 0 ? `, prioritaire ${num(e.isPriority)}` : ""}). Le retirer dans Xibo s'il n'a rien à faire sur cet écran.`,
        { displayGroupId: expected.displayGroupId, eventId, ...(e.campaignId !== null ? { xiboCampaignId: num(e.campaignId) } : {}) },
      );
    }
  }

  if (stopped.length === 0) return { drifts, skipped };
  return { drifts, skipped, stoppedCampaigns: [...new Set(stopped)].sort((a, b) => a.localeCompare(b, "fr")) };
}
