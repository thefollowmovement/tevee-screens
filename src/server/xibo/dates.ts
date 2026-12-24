// Dates envoyées à Xibo : format « Y-m-d H:i:s » (ex. 2026-03-29 03:30:00),
// exprimées dans le fuseau métier (Europe/Paris par défaut).
// À vérifier sur le vrai Xibo : fuseau réellement appliqué par le CMS (voir docs/xibo-api.md).

import { XiboValidationError } from "./errors";

export const XIBO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Une date à envoyer à Xibo : un objet Date, ou une chaîne déjà au format « Y-m-d H:i:s ». */
export type XiboDateInput = Date | string;

/** Vérifie que « AAAA-MM-JJ HH:MM:SS » désigne une date du calendrier (pas de 30/02, de 24:00:00…). */
function dateExiste(value: string): boolean {
  const [a, m, j, h, mi, s] = value.split(/[- :]/).map(Number);
  if (a < 1 || m < 1 || m > 12 || j < 1 || h > 23 || mi > 59 || s > 59) return false;
  const joursDuMois = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return j <= joursDuMois;
}

const formateurs = new Map<string, Intl.DateTimeFormat>();

function formateur(timeZone: string): Intl.DateTimeFormat {
  let f = formateurs.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formateurs.set(timeZone, f);
  }
  return f;
}

/** Formate une date au format Xibo dans le fuseau donné. */
export function formatXiboDate(value: XiboDateInput, timeZone = "Europe/Paris"): string {
  if (typeof value === "string") {
    if (!XIBO_DATE_PATTERN.test(value)) {
      throw new XiboValidationError(
        `Date « ${value} » au mauvais format\u00a0: attendu AAAA-MM-JJ HH:MM:SS.`,
      );
    }
    if (!dateExiste(value)) {
      throw new XiboValidationError(`Date « ${value} » impossible (jour, mois ou heure qui n'existe pas).`);
    }
    return value;
  }
  if (Number.isNaN(value.getTime())) {
    throw new XiboValidationError("Date invalide\u00a0: impossible de l'envoyer à Xibo.");
  }
  const parties = Object.fromEntries(
    formateur(timeZone)
      .formatToParts(value)
      .map((p) => [p.type, p.value]),
  );
  return `${parties.year}-${parties.month}-${parties.day} ${parties.hour}:${parties.minute}:${parties.second}`;
}
