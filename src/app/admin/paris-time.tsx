// Heure de Paris dans les pages de l'équipe Tevee (T16c1) : « (18/11/2026
// 09:12, heure de Paris) » / « (Nov 18, 2026, 9:12 AM, Paris time) », avec
// l'instant exact dans `<time dateTime>` (heure répétée d'octobre).
import { Fragment, type ReactNode } from "react";
import { interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, type AdminKey } from "@/i18n/admin";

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
  iso?: string;
  /** Texte avec `{time}` (par défaut « {time}, heure de Paris »). */
  template?: AdminKey;
  parentheses?: boolean;
}) {
  const parts = interpolateParts<ReactNode>(adminTemplate(locale, template), {
    time: <time dateTime={iso}>{text}</time>,
  });
  const body = parts.map((part, i) => <Fragment key={i}>{part}</Fragment>);
  return parentheses ? <>({body})</> : <>{body}</>;
}
