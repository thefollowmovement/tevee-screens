// Dernière sauvegarde, sur /admin (T71), équipe Tevee hors espace seulement.
// Discret quand tout va bien ; un retard, un dossier illisible ou vidé
// (disque débranché, T75a), ou une horloge fausse (T77a), est un avertissement écrit, pas seulement une couleur.
import type { Locale } from "@/i18n";
import { adminTranslator, type AdminKey } from "@/i18n/admin";
import { adminDateTime } from "@/server/admin/format";
import { backupState } from "@/server/health/backup-state";
import type { ServiceStatus } from "@/server/health/rules";
import type { ServiceState } from "@/server/health/service-state";
import { ParisTime } from "./paris-time";

export function EtatSauvegarde({
  state,
  service,
  now,
  locale,
}: {
  state: ServiceState | null;
  service: ServiceStatus;
  now: Date;
  locale: Locale;
}) {
  const t = adminTranslator(locale);
  const backup = backupState(state, service, now);
  // La sauvegarde connue n'est plus dans le dossier (T75a) : autre conseil.
  const missing = backup.kind === "missing" || (backup.kind === "late" && backup.missing);
  // Que des sauvegardes datées dans le futur (T77a) : l'horloge, pas le disque.
  const clock = backup.kind === "clock" || (backup.kind === "late" && backup.clock === true);
  // T79a : le dossier contient aussi des sauvegardes illisibles : pas « toutes ».
  const unreadableToo = (backup.kind === "clock" || backup.kind === "late") && backup.unreadableToo === true;
  const dateTime = (template: AdminKey, date: Date) => (
    <ParisTime locale={locale} text={adminDateTime(locale, date)} iso={date.toISOString()} template={template} parentheses={false} />
  );

  return (
    <section aria-label={t("admin.backup.region")} data-testid="etat-sauvegarde" data-etat={backup.kind} className="text-sm text-prune/75">
      {backup.kind === "late" || backup.kind === "missing" || backup.kind === "clock" || backup.kind === "unreadable" ? (
        <div
          role="alert"
          className="flex w-full flex-col gap-1 rounded-2xl border border-[#F6C4BE] bg-[#FDE7E4] px-5 py-4 text-base text-[#8F1A10]"
        >
          <p className="font-bold">{t(`admin.backup.${backup.kind}Title`)}</p>
          {backup.lastAt && <p>{dateTime("admin.backup.lastKnown", backup.lastAt)}</p>}
          {missing && <p>{t("admin.backup.missing")}</p>}
          {clock && <p>{t(unreadableToo ? "admin.backup.clockSome" : "admin.backup.clock")}</p>}
          <p>{t(clock ? "admin.backup.clockHelp" : missing ? "admin.backup.missingHelp" : "admin.backup.help")}</p>
          {backup.kind === "unreadable" && backup.error && (
            <details className="text-sm">
              <summary className="flex min-h-11 cursor-pointer items-center font-semibold">{t("admin.technicalDetail")}</summary>
              <p className="break-words whitespace-pre-wrap">{backup.error}</p>
            </details>
          )}
        </div>
      ) : (
        <p>{backup.kind === "ok" ? dateTime("admin.backup.last", backup.lastAt) : t(`admin.backup.${backup.kind}`)}</p>
      )}
    </section>
  );
}
