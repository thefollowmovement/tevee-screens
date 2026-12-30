// « Aujourd'hui sur vos écrans » (T62) : les blocs du jour du planning de la
// semaine (`loadPlanningWeek`, T11a), sans aucun autre calcul d'horaires : ce
// bloc ne peut pas contredire la page Planning. Composants serveur sans état.
import { translate, translatePlural, translator, type Locale } from "@/i18n";
import type { AccessContext } from "@/server/auth";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { loadPlanningWeek } from "@/server/planning/load";
import type { ScreenNowEntry } from "@/server/planning/screen-now";
import type { PlanningBlock, PlanningPhase } from "@/server/planning/week";
import { screensLine } from "@/server/restaurants/shared-labels";
import { hoursText } from "../planning/planning-view";

/** Nombre de lignes montrées (davantage seulement si plus de créneaux sont en cours). */
export const TODAY_LIMIT = 6;

export interface Today {
  blocks: PlanningBlock[];
  /** Une campagne n'a pas pu être calculée : ne pas affirmer qu'il n'y a rien. */
  incomplete: boolean;
  /** Passages de chaque écran à l'instant présent (T69, cartes des écrans). */
  nowByScreen: Record<string, ScreenNowEntry[]>;
}

/** Créneaux du jour (jour de Paris) visibles par ce compte ; `null` si le planning n'a pas pu être lu. */
export async function loadToday(ctx: AccessContext, now: Date, locale: Locale): Promise<Today | null> {
  try {
    const week = await loadPlanningWeek(ctx, {}, now, undefined, locale);
    const day = week.days.find((d) => d.isToday);
    return day ? { blocks: day.blocks, incomplete: week.incomplete, nowByScreen: week.nowByScreen } : null;
  } catch (cause) {
    // Le reste de la page (état des écrans, alertes) reste utile : seul ce bloc le dit.
    console.error(`Programme du jour impossible à lire\u00a0: ${safeErrorLabel(cause)}.`);
    return null;
  }
}

/**
 * Lignes à montrer, dans l'ordre reçu (chronologique). Au-delà de la limite :
 * tout ce qui est à son heure (même pas à jour ou en échec, T69), puis les
 * prochains créneaux, puis les derniers finis.
 */
export function pickToday<T extends { phase: PlanningPhase }>(blocks: readonly T[], limit: number = TODAY_LIMIT): T[] {
  if (blocks.length <= limit) return [...blocks];
  const of = (...phases: PlanningPhase[]) => blocks.filter((b) => phases.includes(b.phase));
  const live = blocks.filter((b) => b.phase !== "upcoming" && b.phase !== "past");
  const others = [...of("upcoming"), ...of("past").reverse()].slice(0, Math.max(0, limit - live.length));
  const kept = new Set([...live, ...others]);
  return blocks.filter((b) => kept.has(b));
}

const PHASE_STYLES: Record<PlanningPhase, string> = {
  live: "bg-[#E2F3E6] text-[#17613A]",
  preparing: "bg-[#FFEFD4] text-[#7A4300]",
  updating: "bg-[#FFEFD4] text-[#7A4300]",
  stopping: "bg-[#FFEFD4] text-[#7A4300]",
  outdated: "bg-[#FDE7E4] text-[#A11A10]",
  failed: "bg-[#FDE7E4] text-[#A11A10]",
  upcoming: "border border-[#ECE1E6] bg-white text-prune",
  past: "bg-[#EFE6EA] text-[#5E4F59]",
};

const NOTE = "rounded-xl bg-fond px-3.5 py-3 text-sm text-[#5E4F59]";

export function TodaySlots({ today, locale }: { today: Today | null; locale: Locale }) {
  const t = translator(locale);
  if (today === null) return <p className={NOTE}>{t("screens.todayUnavailable")}</p>;
  const { blocks, incomplete } = today;
  if (blocks.length === 0) return <p className={NOTE}>{t(incomplete ? "screens.todayIncomplete" : "screens.nothingToday")}</p>;
  const shown = pickToday(blocks);
  const hidden = blocks.length - shown.length;
  return (
    <>
      <ul className="flex flex-col gap-2">
        {shown.map((block) => (
          <li
            key={block.key}
            data-testid="creneau-du-jour"
            data-phase={block.phase}
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-fond px-3.5 py-3 text-prune-noir"
          >
            {/* basis-48 : sur un téléphone étroit, l'état passe sous le texte au lieu de l'écraser. */}
            <p className="min-w-0 flex-1 basis-48 text-[15px] wrap-anywhere">
              <span className="font-semibold">{dayHours(block, locale)}</span> · {block.name}
              <span className="block text-sm text-[#5E4F59]">
                {t("planning.screensLine", { screens: screensLine(block.screenNames, block.otherScreenCount, locale) })}
              </span>
            </p>
            <span
              data-testid="etat-creneau"
              className={`shrink-0 rounded-full px-2.5 py-1 text-[13px] font-semibold ${PHASE_STYLES[block.phase]}`}
            >
              {t(`screens.slot.${block.phase}`)}
            </span>
            {block.note && (
              <p data-testid="note-creneau" className="basis-full text-sm wrap-anywhere text-prune">
                {block.note}
              </p>
            )}
          </li>
        ))}
      </ul>
      {hidden > 0 && <p className="text-sm text-[#5E4F59]">{translatePlural(locale, "screens.moreToday", hidden)}</p>}
      {incomplete && <p className="text-sm text-[#5E4F59]">{t("screens.todayIncomplete")}</p>}
    </>
  );
}

/** « Toute la journée », sinon les heures écrites comme sur le planning. */
function dayHours(block: PlanningBlock, locale: Locale): string {
  return block.from === 0 && block.to === 1440 ? translate(locale, "campaignForm.allDay") : hoursText(block);
}
