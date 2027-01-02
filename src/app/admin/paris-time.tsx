// Heure de Paris dans les pages de l'équipe Tevee (T16c1) : « (18/11/2026
// 09:12, heure de Paris) » / « (Nov 18, 2026, 9:12 AM, Paris time) », avec
// l'instant exact dans `<time dateTime>`. Pendant l'heure répétée d'octobre :
// « (25/10/2026 02:30, heure d'été, heure de Paris) » (T45).
import { Fragment, type ReactNode } from "react";
import { interpolateParts, type Locale } from "@/i18n";
import type { AdminKey } from "@/i18n/admin";
import { parisTimeTemplate } from "@/server/admin/format";

export function ParisTime({
  locale,
  text,
  iso,
  template = "admin.parisTime",
  parentheses = true,
}: {
  locale: Locale;
  /** Date déjà formatée dans la langue. */
  text: string;
  /** Instant exact (ISO) : `dateTime`, et choix de « heure d'été » ou « heure d'hiver ». */
  iso: string;
  /** Texte avec `{time}` (par défaut « {time}, heure de Paris »). */
  template?: AdminKey;
  parentheses?: boolean;
}) {
  const parts = interpolateParts<ReactNode>(parisTimeTemplate(locale, template, new Date(iso)), {
    time: <time dateTime={iso}>{text}</time>,
  });
  const body = parts.map((part, i) => <Fragment key={i}>{part}</Fragment>);
  return parentheses ? <>({body})</> : <>{body}</>;
}
