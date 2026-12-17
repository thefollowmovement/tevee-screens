// Affichage du planning de la semaine (T11b) : grille (écran large), liste par
// jour (téléphone) et légende. Composants serveur sans état : tout vient de
// `loadPlanningWeek` (T11a), rien n'est recalculé ici à part la mise en page.
// T16b3 : textes dans la langue `locale` (français par défaut, identique).
import Link from "next/link";
import { DEFAULT_LOCALE, translate, translator, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { EN_DAY_NAMES, EN_MONTH_NAMES } from "@/server/campaigns/describe";
import type { PlanningWeek } from "@/server/planning/load";
import { EXPRESS_COLOR_INDEX, type PlanningBlock, type PlanningDay } from "@/server/planning/week";
import { screensLine } from "@/server/restaurants/shared-labels";

/** `?semaine=` : un entier écrit tel quel (« -1 », « 3 ») ; tout autre texte (ou plusieurs valeurs) → 0. */
export function readWeekOffset(value: unknown): number {
  if (typeof value !== "string" || !/^-?\d{1,6}$/.test(value)) return 0;
  return Number(value) || 0;
}

/** Hauteur d'une heure dans la grille (rem). */
const HOUR_REM = 3;
/** Hauteur minimale d'un bloc (rem) : un bloc très court ou de durée nulle reste visible. */
const MIN_BLOCK_REM = 1.25;

/**
 * Couleurs des campagnes (`colorIndex` 0 à 5) : fonds clairs avec texte prune
 * foncé, lisibles sur le fond `#F8F3F5`, bord plus soutenu pour les distinguer.
 * La diffusion express a sa couleur fixe : rose Tevee, texte foncé.
 */
const COLORS: readonly string[] = [
  "bg-[#DCE8FF] border-[#2F5DA8]",
  "bg-[#DDF2E3] border-[#2E7D4F]",
  "bg-[#FFE7C7] border-[#B8650A]",
  "bg-[#ECE2FF] border-[#6B45B8]",
  "bg-[#D5F1F0] border-[#1F7F7A]",
  "bg-[#FBEAB0] border-[#8A6A00]",
];
const EXPRESS_COLOR = "bg-rose border-prune-noir";

export function colorClass(colorIndex: number): string {
  if (colorIndex === EXPRESS_COLOR_INDEX) return EXPRESS_COLOR;
  return COLORS[((colorIndex % COLORS.length) + COLORS.length) % COLORS.length]!;
}

const LONG_DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const LONG_MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

/** « lundi 30 novembre » / « Monday, November 30 » (le jour de la semaine vient de l'ordre des 7 jours). */
function longDay(day: string, index: number, locale: Locale): string {
  const month = Number(day.slice(5, 7)) - 1;
  if (locale === "en") return `${EN_DAY_NAMES[index]}, ${EN_MONTH_NAMES[month]} ${Number(day.slice(8, 10))}`;
  return `${LONG_DAYS[index]} ${Number(day.slice(8, 10))} ${LONG_MONTHS[month]}`;
}

/** « 18:00 – 20:00 », ou seulement « 02:30 » pour un bloc de durée nulle (heure répétée d'octobre). */
export function hoursText(block: PlanningBlock): string {
  return block.from === block.to ? block.startText : `${block.startText} – ${block.endText}`;
}

/** « Remplace le contenu habituel », « Dans la rotation » ou « Diffusion express ». */
function kindText(block: PlanningBlock, locale: Locale): string {
  if (block.kind === "express") return translate(locale, "planning.kind.express");
  return translate(locale, block.mode === "rotation" ? "planning.kind.rotation" : "planning.kind.replace");
}

/** Texte complet d'un bloc pour les lecteurs d'écran. */
function blockLabel(block: PlanningBlock, dayText: string, locale: Locale): string {
  const hours =
    block.from === block.to
      ? translate(locale, "planning.blockAt", { time: block.startText })
      : translate(locale, "planning.blockRange", { from: block.startText, to: block.endText });
  return translate(locale, "planning.blockLabel", {
    name: block.name,
    day: dayText,
    hours,
    kind: kindText(block, locale),
    screens: screensLine(block.screenNames, block.otherScreenCount, locale),
  });
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Heure « 14:05 » / « 2:05 PM » (minutes depuis 00:00, heure de Paris). */
function clock(minutes: number, locale: Locale): string {
  return locale === "fr" ? hhmm(minutes) : formatWallTime(locale, hhmm(minutes));
}

/** Graduation de la grille : « 08:00 » ; anglais court « 8 AM » (colonne étroite). */
function hourMark(minutes: number, locale: Locale): string {
  if (locale === "fr") return hhmm(minutes);
  return clock(minutes, locale).replace(":00", "");
}

/** Grille de la semaine (écran large). */
export function WeekGrid({ week, locale = DEFAULT_LOCALE }: { week: PlanningWeek; locale?: Locale }) {
  const t = translator(locale);
  const { from, to } = week.range;
  const hours: number[] = [];
  for (let m = from; m < to; m += 60) hours.push(m);
  const heightRem = ((to - from) / 60) * HOUR_REM;
  const showNow = week.now !== null && week.now.minute >= from && week.now.minute <= to;
  return (
    <section aria-label={t("planning.gridLabel")} data-testid="grille-planning" className="hidden overflow-x-auto rounded-2xl bg-white p-4 md:block">
      <div className="grid min-w-[44rem] grid-cols-[3.5rem_repeat(7,minmax(0,1fr))]">
        <div aria-hidden="true" />
        {week.days.map((day) => (
          <div key={day.day} className="px-1 pb-2 text-center">
            <span
              aria-current={day.isToday ? "date" : undefined}
              data-testid={day.isToday ? "aujourdhui" : undefined}
              className={`inline-block rounded-full px-3 py-1 text-sm font-semibold ${day.isToday ? "bg-prune-noir text-creme" : "text-prune"}`}
            >
              {day.label}
              {day.isToday && <span className="sr-only"> {t("planning.todaySr")}</span>}
            </span>
          </div>
        ))}
        <div aria-hidden="true" className="relative" style={{ height: `${heightRem}rem` }}>
          {hours.map((m) => (
            <span
              key={m}
              data-testid="graduation"
              className="absolute right-2 -translate-y-1/2 text-xs text-[#6E5F69] first:translate-y-0"
              style={{ top: `${((m - from) / 60) * HOUR_REM}rem` }}
            >
              {hourMark(m, locale)}
            </span>
          ))}
        </div>
        {week.days.map((day, index) => (
          <DayColumn
            key={day.day}
            day={day}
            dayText={longDay(day.day, index, locale)}
            from={from}
            heightRem={heightRem}
            hours={hours}
            now={showNow && week.now?.day === day.day ? week.now.minute : null}
            locale={locale}
          />
        ))}
      </div>
    </section>
  );
}

function DayColumn({
  day,
  dayText,
  from,
  heightRem,
  hours,
  now,
  locale,
}: {
  day: PlanningDay;
  dayText: string;
  from: number;
  heightRem: number;
  hours: number[];
  now: number | null;
  locale: Locale;
}) {
  const rem = (minutes: number) => ((minutes - from) / 60) * HOUR_REM;
  return (
    <div
      role="list"
      aria-label={dayText}
      className={`relative border-l border-[#ECE1E6] ${day.isToday ? "bg-[#FFF5F9]" : ""}`}
      style={{ height: `${heightRem}rem` }}
    >
      {hours.map((m) => (
        <div key={m} aria-hidden="true" className="absolute inset-x-0 border-t border-[#ECE1E6]" style={{ top: `${rem(m)}rem` }} />
      ))}
      {day.blocks.map((block) => {
        const width = 100 / block.laneCount;
        return (
          <div
            key={block.key}
            role="listitem"
            data-testid="bloc-planning"
            data-kind={block.kind}
            data-color={block.colorIndex}
            className={`absolute overflow-hidden rounded-md border-l-4 px-1.5 py-0.5 text-xs leading-tight text-prune-noir ${colorClass(block.colorIndex)}`}
            style={{
              top: `${rem(block.from)}rem`,
              height: `max(${((block.to - block.from) / 60) * HOUR_REM}rem, ${MIN_BLOCK_REM}rem)`,
              left: `calc(${block.lane * width}% + 1px)`,
              width: `calc(${width}% - 2px)`,
            }}
          >
            <span className="sr-only">{blockLabel(block, dayText, locale)}</span>
            <span aria-hidden="true" className="block font-semibold wrap-anywhere">
              {block.name}
            </span>
            <span aria-hidden="true" className="block">
              {hoursText(block)}
            </span>
          </div>
        );
      })}
      {now !== null && (
        <div
          data-testid="ligne-maintenant"
          className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-[#E0004D]"
          style={{ top: `${rem(now)}rem` }}
        >
          <span className="sr-only">{translate(locale, "planning.now", { time: clock(now, locale) })}</span>
          <span aria-hidden="true" className="absolute -top-1.5 -left-1.5 h-3 w-3 rounded-full bg-[#E0004D]" />
        </div>
      )}
    </div>
  );
}

/** Liste par jour (téléphone). */
export function WeekList({
  week,
  editHref,
  locale = DEFAULT_LOCALE,
}: {
  week: PlanningWeek;
  editHref: (block: PlanningBlock) => string | null;
  locale?: Locale;
}) {
  const t = translator(locale);
  return (
    <ol aria-label={t("planning.daysLabel")} data-testid="liste-planning" className="flex flex-col gap-3 md:hidden">
      {week.days.map((day, index) => (
        <li key={day.day} data-testid="jour-planning" className={`rounded-2xl p-4 ${day.isToday ? "bg-creme" : "bg-white"}`}>
          <h2 className="font-bold text-prune-noir">
            <span className="sr-only">{longDay(day.day, index, locale)}</span>
            <span aria-hidden="true">{day.label}</span>
            {day.isToday && <span className="ml-2 rounded-full bg-prune-noir px-2 py-0.5 text-xs text-creme">{t("planning.today")}</span>}
          </h2>
          {day.blocks.length === 0 ? (
            // Campagne impossible à calculer (T72) : on ne sait pas si ce jour est vraiment vide.
            <p className="mt-1 text-sm text-[#5E4F59]">{t(week.incomplete ? "planning.nothingSure" : "planning.nothing")}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {day.blocks.map((block) => {
                const href = editHref(block);
                const content = (
                  <>
                    <span aria-hidden="true" className={`mt-1 h-3 w-3 shrink-0 rounded-full border-2 ${colorClass(block.colorIndex)}`} />
                    <span className="min-w-0 wrap-anywhere">
                      <span className="font-semibold">{hoursText(block)}</span> · {block.name} · {kindText(block, locale)}
                      <span className="block text-sm text-[#5E4F59]">
                        {t("planning.screensLine", { screens: screensLine(block.screenNames, block.otherScreenCount, locale) })}
                      </span>
                    </span>
                  </>
                );
                return (
                  <li key={block.key} data-testid="ligne-planning">
                    {href ? (
                      <Link
                        href={href}
                        className="flex min-h-11 items-start gap-2 rounded-lg text-prune-noir underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
                      >
                        {content}
                      </Link>
                    ) : (
                      <div className="flex min-h-11 items-start gap-2 text-prune-noir">{content}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Légende : une pastille par campagne / diffusion de la semaine. */
export function Legend({
  week,
  editHref,
  locale = DEFAULT_LOCALE,
}: {
  week: PlanningWeek;
  editHref: (sourceId: string, kind: "campaign" | "express") => string | null;
  locale?: Locale;
}) {
  const t = translator(locale);
  return (
    <section aria-labelledby="legende-titre" data-testid="legende" className="flex flex-col gap-2 rounded-2xl bg-white p-4">
      <h2 id="legende-titre" className="font-bold text-prune-noir">
        {t("planning.legendTitle")}
      </h2>
      <ul className="flex flex-col gap-1">
        {week.legend.map((entry) => {
          const href = editHref(entry.sourceId, entry.kind);
          return (
            <li key={entry.key} data-testid="entree-legende" className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">
              <span aria-hidden="true" className={`h-4 w-4 shrink-0 rounded border-l-4 ${colorClass(entry.colorIndex)}`} />
              <span className="min-w-0 font-semibold wrap-anywhere text-prune-noir">{entry.name}</span>
              <span className="text-sm text-[#5E4F59]">{entry.description}</span>
              {href && (
                <Link
                  href={href}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-semibold text-prune-noir underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
                >
                  {t("planning.edit")}
                  <span className="sr-only"> {t("planning.editCampaignSr", { name: entry.name })}</span>
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      <p className="text-sm text-prune">{t("planning.outside")}</p>
    </section>
  );
}
