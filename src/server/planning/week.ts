// Planning de la semaine (T11a) : calcul pur, sans base ni Xibo.
//
// Reçoit des « sources » (une campagne, une diffusion express) avec leurs
// créneaux en instants réels, et les range dans les 7 jours (lundi → dimanche)
// d'une semaine en heure murale de Paris : un créneau qui passe minuit est
// coupé en deux blocs, les blocs qui se chevauchent dans un jour sont placés
// en colonnes (`lane` / `laneCount`). Les créneaux d'une campagne viennent de
// `occurrences` (lu par `load.ts`) : aucune règle de récurrence ici.
// Les choix (plage, couleurs, colonnes) sont écrits dans docs/decisions.md
// (« T11a : planning de la semaine, moteur »).
// T16b3 : langue en option (français par défaut, texte identique) ; heures
// anglaises « 6:00 PM », jours « Mon, Nov 30 », toujours heure de Paris.
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { toParisInputValue } from "@/server/publish/period";
import { addDays, daysBetween, isoWeekday, parisDayOf, parisInstant } from "@/server/campaigns/calendar";
import type { Occurrence } from "@/server/campaigns/occurrences";
import type { CampaignMode } from "@/server/campaigns/rule";
import {
  FIRST_PREVIEW_MONDAY,
  formatShortDay,
  formatWeekTitle,
  LAST_PREVIEW_MONDAY,
} from "@/server/campaigns/week-preview";

/** Nombre de couleurs des campagnes (0 à 5) ; la diffusion express a la sienne. */
export const CAMPAIGN_COLOR_COUNT = 6;
/** Couleur fixe de toutes les diffusions express (hors de la palette des campagnes). */
export const EXPRESS_COLOR_INDEX = CAMPAIGN_COLOR_COUNT;

/** Plage affichée par défaut : 08:00 → 24:00 (en minutes depuis 00:00). */
export const DEFAULT_RANGE = { from: 8 * 60, to: 24 * 60 } as const;

/** Textes français de la légende (compatibilité). */
export const LEGEND_TEXTS = {
  replace: translate("fr", "planning.kind.replace"),
  rotation: translate("fr", "planning.kind.rotation"),
  express: translate("fr", "planning.legend.express"),
} as const;

export type PlanningKind = "campaign" | "express";

/** Une campagne ou une diffusion express, avec ses créneaux réels. */
export interface PlanningSource {
  kind: PlanningKind;
  sourceId: string;
  name: string;
  /** Campagne seulement ; null pour une diffusion express. */
  mode: CampaignMode | null;
  colorIndex: number;
  /** Instants réels `[start, end)` (ceux hors de la semaine sont ignorés). */
  intervals: readonly Occurrence[];
  /** Écrans visés visibles par ce compte (déjà triés). */
  screenNames: readonly string[];
  /** Gérant : écrans d'autres restaurants (comptés, jamais nommés). */
  otherScreenCount: number;
  /** Diffusion express pas encore envoyée aux écrans : jamais dite « en cours » (T62). */
  pending?: boolean;
  /** Dernière mise à jour des écrans pas aboutie (campagne, T69 ; lancement express à la réponse perdue, T72) : jamais dite « en cours » sans nuance. */
  sync?: SourceSync | null;
  /** Avertissement d'une diffusion en cours (dernière mise à jour en échec), montré avec le créneau (T69). */
  warning?: string | null;
  /** Diffusion en cours : devant quoi elle passe sur le même écran, déjà traduit (T77b). */
  overlap?: string | null;
  /** Diffusion remplacée dont le passage n'est pas encore retiré des écrans (T69) : jamais dite « Terminé ». */
  stopping?: { message: string | null } | null;
}

/** Mise à jour des écrans en cours ou en échec (T69). */
export interface SourceSync {
  kind: "running" | "failed";
  /** Texte de la page « Campagnes », déjà traduit. */
  message: string;
  /** Une version précédente peut passer en ce moment sur un écran de ce compte. */
  mayPlay: boolean;
  /** Un passage, à n'importe quelle heure, est (ou peut être) sur un écran de ce compte. */
  scheduled: boolean;
  /** Vrai : ce créneau fini est bien passé, quoi qu'il soit arrivé depuis (T72). */
  aired?: (slot: Occurrence) => boolean;
  /** Instant de la demande. */
  since: Date;
}

/**
 * Où en est un bloc à l'instant « maintenant » : fini, en cours, pas commencé.
 * « preparing » : son heure est là, mais la diffusion express (ou la première mise en ligne) n'est pas encore partie.
 * T69, campagne à son heure dont la mise à jour n'a pas abouti : « updating » (en
 * cours) ou « outdated » (en échec), une version précédente passe peut-être ;
 * « failed » : en échec, rien n'est à l'antenne. « stopping » : diffusion
 * remplacée, pas encore retirée des écrans.
 */
export type PlanningPhase = "past" | "stopping" | "live" | "preparing" | "updating" | "outdated" | "failed" | "upcoming";

export interface PlanningBlock {
  /** Unique dans la semaine (clé d'affichage). */
  key: string;
  kind: PlanningKind;
  sourceId: string;
  name: string;
  /** Minutes depuis 00:00 (heure murale de Paris), de 0 à 1440. */
  from: number;
  to: number;
  /** « 18:00 » (« 00:00 » pour la suite d'un créneau commencé la veille) ; anglais « 6:00 PM ». */
  startText: string;
  /** « 20:00 », ou « minuit » quand le bloc va jusqu'à la fin du jour ; anglais « 8:00 PM », « midnight ». */
  endText: string;
  mode: CampaignMode | null;
  screenNames: string[];
  screenCount: number;
  otherScreenCount: number;
  colorIndex: number;
  /** État à l'instant `now` reçu (T62). */
  phase: PlanningPhase;
  /** Explication à montrer sous le créneau (mise à jour des écrans en cours ou en échec, T69), sinon null. */
  note: string | null;
  /** Colonne du bloc (0 = la plus à gauche) parmi `laneCount` colonnes. */
  lane: number;
  laneCount: number;
}

export interface PlanningDay {
  /** « AAAA-MM-JJ » */
  day: string;
  /** « lun. 30 nov. » */
  label: string;
  isToday: boolean;
  blocks: PlanningBlock[];
}

export interface PlanningLegendEntry {
  key: string;
  kind: PlanningKind;
  sourceId: string;
  name: string;
  mode: CampaignMode | null;
  colorIndex: number;
  /** « Remplace le contenu habituel », « Dans la rotation », « Diffusion express — passe devant tout ». */
  description: string;
}

/** Semaine affichée (sans contenu). */
export interface PlanningWeekFrame {
  monday: string;
  sunday: string;
  /** « Semaine du 30 novembre 2026 » */
  title: string;
  /** La semaine affichée contient `now`. */
  current: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Décalage réellement appliqué (après bornes), en semaines depuis celle de `now`. */
  weekOffset: number;
  /** Lundi 00:00 → lundi suivant 00:00, heure de Paris (instants réels). */
  start: Date;
  end: Date;
}

export interface PlanningCalendar {
  days: PlanningDay[];
  /** Plage horaire affichée, en minutes. */
  range: { from: number; to: number };
  /** Ligne « maintenant » ; null si `now` n'est pas dans la semaine affichée. */
  now: { day: string; minute: number } | null;
  legend: PlanningLegendEntry[];
  /** Aucun bloc dans la semaine. */
  empty: boolean;
}

/** 2 100 semaines couvrent déjà 2000 → 2037 (même borne que l'aperçu d'une campagne). */
const MAX_OFFSET = 2100;

function mondayOf(day: string): string {
  return addDays(day, 1 - isoWeekday(day));
}

function clampMonday(monday: string): string {
  if (monday < FIRST_PREVIEW_MONDAY) return FIRST_PREVIEW_MONDAY;
  if (monday > LAST_PREVIEW_MONDAY) return LAST_PREVIEW_MONDAY;
  return monday;
}

/** « HH:MM » à Paris d'un instant. */
function wallTime(instant: Date): string {
  return toParisInputValue(instant).slice(11, 16);
}

function wallMinutes(instant: Date): number {
  const time = wallTime(instant);
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/**
 * Semaine affichée : celle de `now` (offset 0), décalée de ± `weekOffset`
 * semaines, bornée entre 2000 et 2037. Un décalage absurde (NaN, infini, pas
 * un nombre) vaut 0 ; un décalage décimal est tronqué. `now` invalide → erreur
 * (c'est l'horloge du serveur, jamais une saisie).
 */
export function planningWeekFrame(now: Date, weekOffset: unknown = 0, locale: Locale = DEFAULT_LOCALE): PlanningWeekFrame {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("Horloge invalide.");
  const offset =
    typeof weekOffset === "number" && Number.isFinite(weekOffset)
      ? Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, Math.trunc(weekOffset)))
      : 0;
  const today = parisDayOf(now);
  const base = clampMonday(mondayOf(today));
  const monday = clampMonday(addDays(base, 7 * offset));
  const sunday = addDays(monday, 6);
  return {
    monday,
    sunday,
    title: formatWeekTitle(monday, locale),
    current: today >= monday && today <= sunday,
    canGoBack: monday > FIRST_PREVIEW_MONDAY,
    canGoForward: monday < LAST_PREVIEW_MONDAY,
    // `|| 0` : jamais « -0 ».
    weekOffset: daysBetween(base, monday) / 7 || 0,
    start: parisInstant(monday, "00:00"),
    end: parisInstant(sunday, "24:00"),
  };
}

type RawBlock = Omit<PlanningBlock, "lane" | "laneCount">;

/** « 18:00 » / « 6:00 PM » (heure murale de Paris). */
function clockText(time: string, locale: Locale): string {
  return locale === "fr" ? time : formatWallTime(locale, time);
}

/** État du bloc `[start, end)` à `now`, sur les instants réels (juste aussi pendant l'heure répétée d'octobre). */
function phaseOf(start: Date, end: Date, now: Date, source: PlanningSource): PlanningPhase {
  if (end <= now) return source.stopping ? "stopping" : "past";
  if (start > now) return "upcoming";
  if (source.pending) return "preparing";
  if (!source.sync) return "live";
  if (source.sync.kind === "failed") return source.sync.mayPlay ? "outdated" : "failed";
  return source.sync.mayPlay ? "updating" : "preparing";
}

/** Explication d'un bloc (T69) : sobre avant et après le créneau, complète pendant. */
function noteOf(phase: PlanningPhase, slot: Occurrence, source: PlanningSource, locale: Locale): string | null {
  const { sync, warning, overlap } = source;
  if (phase === "live") return [overlap, warning].filter(Boolean).join(" ") || null;
  if (phase === "stopping") return source.stopping?.message ?? null;
  if (!sync) return null;
  if (phase === "upcoming") return sync.kind === "failed" ? sync.message : null;
  if (phase === "past") {
    // Aucun passage enregistré : doute, même après « Réessayer ». Sinon la version d'avant a pu
    // passer : doute seulement si l'échec date d'avant la fin du créneau.
    const doubtful = !sync.scheduled || (sync.kind === "failed" && sync.since < slot.end);
    return doubtful && !sync.aired?.(slot) ? translate(locale, "screens.slotNote.past") : null;
  }
  return phase === "outdated" ? `${sync.message} ${translate(locale, "screens.slotNote.outdated")}` : sync.message;
}

/** Blocs d'une source dans un jour (un créneau qui passe minuit donne un bloc chaque jour). */
function blocksOfDay(source: PlanningSource, day: string, dayStart: Date, dayEnd: Date, now: Date, locale: Locale): RawBlock[] {
  const result: RawBlock[] = [];
  source.intervals.forEach((o, index) => {
    if (!(o.end > dayStart && o.start < dayEnd)) return;
    const from = o.start <= dayStart ? 0 : wallMinutes(o.start);
    const untilEnd = o.end >= dayEnd;
    // Heure répétée d'octobre : une fin « plus tôt » en heure murale que le début reste au début.
    const to = Math.max(from, untilEnd ? 1440 : wallMinutes(o.end));
    const slot = { start: o.start <= dayStart ? dayStart : o.start, end: untilEnd ? dayEnd : o.end };
    const phase = phaseOf(slot.start, slot.end, now, source);
    result.push({
      key: `${source.kind}:${source.sourceId}:${day}:${index}`,
      kind: source.kind,
      sourceId: source.sourceId,
      name: source.name,
      from,
      to,
      startText: clockText(from === 0 ? "00:00" : wallTime(o.start), locale),
      endText: untilEnd ? translate(locale, "planning.midnight") : clockText(wallTime(o.end), locale),
      mode: source.mode,
      screenNames: [...source.screenNames],
      screenCount: source.screenNames.length,
      otherScreenCount: source.otherScreenCount,
      colorIndex: source.colorIndex,
      phase,
      note: noteOf(phase, slot, source, locale),
    });
  });
  return result;
}

/**
 * Colonnes des blocs d'un jour. Tri par début, puis par fin la plus tardive,
 * puis dans l'ordre reçu (stable). Chaque bloc prend la première colonne
 * libre (dont le dernier bloc finit au plus tard à son début). Un « groupe »
 * = blocs reliés par des chevauchements : tous ses blocs reçoivent
 * `laneCount` = nombre de colonnes utilisées par ce groupe. Un bloc qui finit
 * à 18:00 et un bloc qui commence à 18:00 ne se chevauchent pas.
 */
export function assignLanes<T extends { from: number; to: number }>(blocks: readonly T[]): (T & { lane: number; laneCount: number })[] {
  const order = blocks
    .map((block, index) => ({ block, index }))
    .sort((a, b) => a.block.from - b.block.from || b.block.to - a.block.to || a.index - b.index);
  const placed: (T & { lane: number; laneCount: number })[] = [];
  let group: (T & { lane: number; laneCount: number })[] = [];
  let laneEnds: number[] = [];
  let groupEnd = -1;
  const closeGroup = () => {
    for (const b of group) b.laneCount = laneEnds.length;
    group = [];
    laneEnds = [];
  };
  for (const { block } of order) {
    // Un bloc de durée nulle « occupe » quand même sa minute (sinon il serait caché sous un autre).
    const end = Math.max(block.to, block.from + 1);
    if (group.length > 0 && block.from >= groupEnd) closeGroup();
    let lane = laneEnds.findIndex((laneEnd) => laneEnd <= block.from);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(end);
    } else {
      laneEnds[lane] = end;
    }
    groupEnd = group.length === 0 ? end : Math.max(groupEnd, end);
    const item = { ...block, lane, laneCount: 0 };
    group.push(item);
    placed.push(item);
  }
  closeGroup();
  return placed;
}

/** 08:00 → 24:00, élargie vers le haut à l'heure pleine du bloc qui commence le plus tôt. */
export function displayRange(blocks: readonly { from: number }[]): { from: number; to: number } {
  const earliest = Math.min(DEFAULT_RANGE.from, ...blocks.map((b) => b.from));
  return { from: Math.floor(earliest / 60) * 60, to: DEFAULT_RANGE.to };
}

function describe(source: PlanningSource, locale: Locale): string {
  if (source.kind === "express") return translate(locale, "planning.legend.express");
  return translate(locale, source.mode === "rotation" ? "planning.kind.rotation" : "planning.kind.replace");
}

/**
 * Range les sources dans la semaine `frame`. L'ordre des sources donne l'ordre
 * de la légende et départage les blocs qui commencent et finissent pareil.
 * Une source sans bloc dans la semaine n'est pas dans la légende.
 */
export function buildPlanningCalendar(
  frame: PlanningWeekFrame,
  sources: readonly PlanningSource[],
  now: Date,
  locale: Locale = DEFAULT_LOCALE,
): PlanningCalendar {
  const today = parisDayOf(now);
  const days: PlanningDay[] = [];
  const shown = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const day = addDays(frame.monday, i);
    const dayStart = parisInstant(day, "00:00");
    const dayEnd = parisInstant(day, "24:00");
    const raw = sources.flatMap((source) => blocksOfDay(source, day, dayStart, dayEnd, now, locale));
    for (const b of raw) shown.add(`${b.kind}:${b.sourceId}`);
    days.push({ day, label: formatShortDay(day, locale), isToday: day === today, blocks: assignLanes(raw) });
  }
  const all = days.flatMap((d) => d.blocks);
  const legend = sources
    .filter((s) => shown.has(`${s.kind}:${s.sourceId}`))
    .map((s) => ({
      key: `${s.kind}:${s.sourceId}`,
      kind: s.kind,
      sourceId: s.sourceId,
      name: s.name,
      mode: s.mode,
      colorIndex: s.colorIndex,
      description: describe(s, locale),
    }));
  return {
    days,
    range: displayRange(all),
    now: frame.current ? { day: today, minute: wallMinutes(now) } : null,
    legend,
    empty: all.length === 0,
  };
}
