// T86 : une modification d'événement (`PUT /schedule/{eventId}`) a-t-elle été
// ignorée par Xibo ? Le vrai Xibo répond `[]` : rien ne le dit. Comparaison
// PURE de l'événement relu avant et après la modification.
//
// On ne répond « ignorée » que sur une preuve : une valeur lisible, la même
// avant et après, et qui n'est pas celle demandée. Pour l'horaire, il faut en
// plus qu'elle soit bien l'une de celles que Tevee avait envoyées avant
// (`sent`) : si Xibo rend une date autrement qu'on ne l'envoie (autre fuseau,
// arrondi…), l'écart est permanent et ne prouve rien. De même, une valeur relue
// VIDE ne prouve jamais rien : Xibo pourrait la rendre toujours vide. Dans le
// doute : pas ignorée.
import { DAY_NAMES, joinFrench } from "@/server/campaigns/describe";
import { parisWallCandidates, toParisInputValue } from "@/server/publish/period";
import { readXiboId, type XiboScheduleEvent, type XiboScheduleInput } from "@/server/xibo";

/** Valeur vide : pas de répétition, pas de fin de répétition. Au plus un soupçon, jamais une preuve. */
const NONE = "aucune";
const HOUR_MS = 3_600_000;

const isNone = (value: unknown) => value === null || value === "" || value === 0 || value === "0";

/**
 * Date d'un événement relu, en heure murale de Paris à la minute
 * (« AAAA-MM-JJTHH:MM ») : secondes Unix (nombre ou texte), « AAAA-MM-JJ
 * HH:MM[:SS] », ou ISO avec ou sans décalage. `undefined` : illisible.
 */
export function readEventDate(value: unknown): string | undefined {
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    const seconds = Number(value);
    return seconds > 0 ? toParisInputValue(new Date(seconds * 1000)) || undefined : undefined;
  }
  if (typeof value !== "string") return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
  if (!m) return undefined;
  const [, day, time, seconds = "00", offset] = m;
  if (offset === undefined) return `${day}T${time}`;
  const zone = offset === "Z" ? "Z" : `${offset.slice(0, 3)}:${offset.slice(-2)}`;
  return toParisInputValue(new Date(`${day}T${time}:${seconds}${zone}`)) || undefined;
}

/**
 * Lectures possibles d'une date envoyée. Heure sautée au passage à l'heure
 * d'été (02:30 le dernier dimanche de mars) : Xibo la décale d'une heure.
 */
function sentDate(value: XiboScheduleInput["fromDt"]): string[] | null {
  if (typeof value !== "string") return null;
  const wall = value.slice(0, 16).replace(" ", "T");
  if (parisWallCandidates(wall)?.length !== 0) return [wall];
  const utc = Date.parse(`${wall}:00Z`);
  return [utc - HOUR_MS, utc, utc + HOUR_MS].map((t) => new Date(t).toISOString().slice(0, 16));
}

function readInteger(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return typeof value === "string" && /^\d+$/.test(value) ? String(Number(value)) : undefined;
}

function readRecurrence(value: unknown): string | undefined {
  if (value === null || value === "" || value === "None") return NONE;
  return typeof value === "string" ? value : undefined;
}

function readDays(value: unknown): string | undefined {
  const parts: unknown[] = Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((d) => d.trim()) : [];
  const days = parts.map(readInteger);
  if (days.length === 0 || days.some((d) => d === undefined)) return undefined;
  return [...new Set(days)].sort().join(",");
}

/** Partie d'un événement que Tevee peut changer par une modification. */
interface Field {
  name: string;
  read(row: XiboScheduleEvent): string | undefined;
  /** Lectures possibles de ce qui est envoyé ; `null` : sans objet pour cet horaire. */
  wanted(input: ScheduleTiming): string[] | null;
}

export type ScheduleTiming = Pick<
  XiboScheduleInput,
  "fromDt" | "toDt" | "isPriority" | "recurrenceType" | "recurrenceRange" | "recurrenceRepeatsOn"
>;

const TIMING_FIELDS: readonly Field[] = [
  { name: "début", read: (e) => readEventDate(e.fromDt), wanted: (i) => sentDate(i.fromDt) },
  { name: "fin", read: (e) => readEventDate(e.toDt), wanted: (i) => sentDate(i.toDt) },
  { name: "priorité", read: (e) => readInteger(e.isPriority), wanted: (i) => [String(i.isPriority)] },
  { name: "répétition", read: (e) => readRecurrence(e.recurrenceType), wanted: (i) => [i.recurrenceType || NONE] },
  {
    name: "fin de répétition",
    read: (e) => (isNone(e.recurrenceRange) ? NONE : readEventDate(e.recurrenceRange)),
    // Sans répétition, Xibo peut garder l'ancienne date : elle n'a plus d'effet.
    wanted: (i) => (i.recurrenceType ? (i.recurrenceRange == null ? [NONE] : sentDate(i.recurrenceRange)) : null),
  },
  {
    name: "jours",
    read: (e) => readDays(e.recurrenceRepeatsOn),
    wanted: (i) => (i.recurrenceType === "Week" && i.recurrenceRepeatsOn ? [readDays(i.recurrenceRepeatsOn)!] : null),
  },
];

/** Valeur commune à toutes les lignes d'un événement ; `undefined` : absent, illisible ou lignes contradictoires. */
function common(rows: readonly XiboScheduleEvent[], read: (row: XiboScheduleEvent) => string | undefined): string | undefined {
  const values = new Set(rows.map(read));
  return values.size === 1 ? [...values][0] : undefined;
}

/** Contenu (le visuel) d'une ligne : numéro de campagne Xibo en texte ; `undefined` s'il est absent ou illisible. */
export const contentOfRow = (row: XiboScheduleEvent) => readXiboId(row.campaignId)?.toString();

/** Contenu (le visuel) visé par un événement ; `undefined` : absent, illisible ou lignes contradictoires (T90a). */
export const readContent = (rows: readonly XiboScheduleEvent[]) => common(rows, contentOfRow);

/** Nom du contenu visé (le visuel) parmi les valeurs gardées. */
const CONTENT = "campagne Xibo n°";

/** Ancienne valeur encore en place dans Xibo : nom du champ, et valeur relue. */
export interface KeptValue {
  name: string;
  value: string;
}

/** Xibo vise-t-il encore l'ancien contenu (le visuel) ? */
const keepsOldContent = (kept: readonly KeptValue[]) => kept.some((k) => k.name === CONTENT);

/** Pour le journal du worker : « début 2026-12-01T17:00 ». */
export const keptForLog = (kept: readonly KeptValue[]) => kept.map((k) => `${k.name} ${k.value}`);

/**
 * Anciennes valeurs encore en place ; `[]` : aucune preuve que la
 * modification ait été ignorée.
 * `before`, `after` : lignes de CET événement, lues avant et après.
 * `sent` : horaires envoyés auparavant pour cet événement ; `null` : pas encore
 * cherchés, simple soupçon (valeurs vides comprises).
 */
export function keptValues(
  before: readonly XiboScheduleEvent[],
  after: readonly XiboScheduleEvent[],
  wanted: ScheduleTiming & Pick<XiboScheduleInput, "campaignId">,
  sent: readonly ScheduleTiming[] | null,
): KeptValue[] {
  /** Valeur inchangée malgré la modification. */
  const unchanged = (read: Field["read"]) => {
    const value = common(after, read);
    return value !== undefined && value === common(before, read) ? value : undefined;
  };
  const found: KeptValue[] = [];
  // Un numéro de campagne Xibo n'a qu'une lecture possible : pas besoin de `sent`.
  const content = unchanged(contentOfRow);
  if (content !== undefined && content !== String(wanted.campaignId)) found.push({ name: CONTENT, value: content });
  for (const field of TIMING_FIELDS) {
    const expected = field.wanted(wanted);
    const value = unchanged(field.read);
    if (expected === null || value === undefined || expected.includes(value)) continue;
    if (sent !== null && (value === NONE || !sent.some((s) => field.wanted(s)?.includes(value)))) continue;
    found.push({ name: field.name, value });
  }
  return found;
}

// --- T87a : texte de l'alerte de l'équipe Tevee (jamais montré au commerçant) ---

export const KEPT_OLD_CONTENT = "l'ancien visuel";
export const KEPT_OLD_SCREENS = "les anciens écrans";

const RECURRENCE_NAMES = new Map([
  ["Day", " (tous les jours)"],
  ["Week", " (certains jours de la semaine)"],
]);

/** « 2026-12-01T17:00 » (déjà une heure murale de Paris) → « 01/12/2026 17:00 ». */
const wallText = (wall: string) => `${wall.slice(8, 10)}/${wall.slice(5, 7)}/${wall.slice(0, 4)} ${wall.slice(11)}`;

/** Ce que Xibo a gardé pour un événement, en français simple : « l'ancien horaire (…) », « l'ancien visuel »… */
export function keptForTeam(kept: readonly KeptValue[]): string[] {
  const value = (name: string) => kept.find((k) => k.name === name)?.value;
  const [start, end] = [value("début"), value("fin")];
  const hours = [...(start ? [`début le ${wallText(start)}`] : []), ...(end ? [`fin le ${wallText(end)}`] : [])];
  const recurrence = value("répétition");
  const lastDay = value("fin de répétition");
  const days = value("jours");
  return [
    ...(hours.length > 0 ? [`l'ancien horaire (premier passage\u00a0: ${hours.join(", ")}, heure de Paris)`] : []),
    ...(recurrence ? [`l'ancienne répétition${RECURRENCE_NAMES.get(recurrence) ?? ""}`] : []),
    ...(days ? [`les anciens jours (${joinFrench(days.split(",").map((d) => DAY_NAMES[Number(d) - 1] ?? "?"))})`] : []),
    ...(lastDay ? [`l'ancienne date de fin (${wallText(lastDay).slice(0, 10)})`] : []),
    ...(value("priorité") ? ["l'ancienne priorité"] : []),
    ...(keepsOldContent(kept) ? [KEPT_OLD_CONTENT] : []),
  ];
}

/** Phrase de l'alerte ; les répétitions (plusieurs écrans dans le même cas) sont retirées. */
export const ignoredTeamText = (kept: readonly string[]) =>
  `Xibo n'a pas pris en compte la modification, il a gardé\u00a0: ${joinFrench([...new Set(kept)])}.`;
