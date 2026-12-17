// Conversion d'une règle de campagne en partie horaire d'un événement Xibo (T09a).
//
// Décisions (docs/decisions.md, T09a) :
// - dates en heures murales de Paris « AAAA-MM-JJ HH:MM:SS », syncTimezone = false :
//   Xibo réglé sur Europe/Paris répète ainsi à la même heure locale après un
//   changement d'heure ; 24:00 s'écrit « lendemain 00:00:00 » ;
// - une seule fois : pas de récurrence (recurrenceType vide, efface une
//   récurrence précédente lors d'une modification) ;
// - tous les jours : Day/1 ; certains jours : Week/1 + jours cochés, et le
//   premier créneau est posé sur le premier jour coché (Xibo diffuse toujours
//   la première occurrence, même un jour non coché) ;
// - recurrenceRange = date de fin à 23:59:59 : tout créneau du dernier jour
//   commence au plus tard à 23:59, celui du lendemain à 00:00 au plus tôt, donc
//   juste que Xibo compare avec « < » ou « <= » ; null sans date de fin ;
// - isPriority : « replace » → 1, « rotation » → 0 (10 = diffusion express).
// Un événement par écran : les groupes d'écrans, la campagne Xibo et le type
// d'événement sont ajoutés par la tâche de synchronisation (T09b).
import type { XiboScheduleInput } from "@/server/xibo/client";
import { xiboWallDate } from "./calendar";
import { firstOccurrenceDay } from "./occurrences";
import type { CampaignMode, CampaignTiming } from "./rule";

export const CAMPAIGN_PRIORITY: Record<CampaignMode, number> = { replace: 1, rotation: 0 };

export type CampaignXiboSchedule = Required<
  Pick<XiboScheduleInput, "isPriority" | "recurrenceType" | "recurrenceRange" | "syncTimezone">
> &
  Pick<XiboScheduleInput, "recurrenceDetail" | "recurrenceRepeatsOn"> & {
    fromDt: string;
    toDt: string;
  };

/** Partie horaire de l'événement Xibo d'une campagne (règle déjà validée). */
export function toXiboSchedule(rule: CampaignTiming): CampaignXiboSchedule {
  const startTime = rule.allDay ? "00:00" : (rule.startTime ?? "00:00");
  const endTime = rule.allDay ? "24:00" : (rule.endTime ?? "24:00");
  const common = { isPriority: CAMPAIGN_PRIORITY[rule.mode], syncTimezone: false };

  if (rule.frequency === "once") {
    return {
      ...common,
      fromDt: xiboWallDate(rule.startDate, startTime),
      toDt: xiboWallDate(rule.endDate ?? rule.startDate, endTime),
      recurrenceType: "",
      recurrenceRange: null,
    };
  }

  const firstDay = firstOccurrenceDay(rule);
  if (firstDay === null) throw new Error("Campagne « certains jours » sans jour coché.");
  const recurrenceRange = rule.endDate === null ? null : `${rule.endDate} 23:59:59`;
  const base = {
    ...common,
    fromDt: xiboWallDate(firstDay, startTime),
    toDt: xiboWallDate(firstDay, endTime),
    recurrenceDetail: 1,
    recurrenceRange,
  };
  if (rule.frequency === "daily") return { ...base, recurrenceType: "Day" };
  return { ...base, recurrenceType: "Week", recurrenceRepeatsOn: [...rule.weekdays].sort((a, b) => a - b) };
}
