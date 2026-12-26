// État du service en bas de l'en-tête de /admin (T66) : e-mails d'alerte,
// e-mail d'essai et place libre sur le disque. Discret quand tout va bien ; un
// échec d'envoi est un avertissement écrit, pas seulement une couleur. Les
// détails techniques sont repliés, identifiants SMTP déjà masqués par le worker.
import { AutoRefresh } from "@/components/auto-refresh";
import type { Locale } from "@/i18n";
import { adminTranslator, type AdminKey } from "@/i18n/admin";
import { formatTime } from "@/i18n/format";
import { adminDateTime } from "@/server/admin/format";
import type { ServiceStatus } from "@/server/health/rules";
import {
  diskState,
  emailState,
  emailTestRefusal,
  emailTestState,
  type EmailTestState,
  type ServiceState,
} from "@/server/health/service-state";
import { formatDiskSize } from "@/server/storage/limits";
import { envoyerEmailEssai } from "./actions";
import { EmailEssaiForm } from "./email-essai";
import { ParisTime } from "./paris-time";

export function EtatService({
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
  const email = emailState(state, service);
  const test = email.kind === "off" ? null : emailTestState(state, now);
  const waiting = test?.kind === "waiting";
  const refusal = emailTestRefusal(state, service, now);
  const disk = diskState(state, now);
  const size = disk.freeBytes === null ? null : formatDiskSize(locale, disk.freeBytes);
  const dateTime = (template: AdminKey, date: Date) => (
    <ParisTime locale={locale} text={adminDateTime(locale, date)} iso={date.toISOString()} template={template} parentheses={false} />
  );

  return (
    <section
      aria-label={t("admin.state.region")}
      data-testid="etat-service"
      className="flex flex-col items-start gap-2 text-sm text-prune/75"
    >
      {waiting && <AutoRefresh active intervalMs={3000} />}
      {email.kind === "failing" ? (
        <div
          role="alert"
          data-testid="etat-emails"
          data-etat="failing"
          className="flex w-full flex-col gap-1 rounded-2xl border border-[#F6C4BE] bg-[#FDE7E4] px-5 py-4 text-base text-[#8F1A10]"
        >
          <p className="font-bold">{dateTime("admin.state.email.failing", email.since)}</p>
          <p>{t("admin.state.email.failingHelp")}</p>
          <Detail text={email.error} locale={locale} />
        </div>
      ) : (
        <div data-testid="etat-emails" data-etat={email.kind}>
          <p>
            {email.kind === "unknown" &&
              t(email.reason === "never_started" ? "admin.state.email.neverStarted" : "admin.state.email.silent")}
            {email.kind === "off" && t("admin.state.email.off")}
            {email.kind === "active" &&
              (email.lastOkAt ? dateTime("admin.state.email.activeLast", email.lastOkAt) : t("admin.state.email.activeNone"))}
          </p>
          {email.kind === "off" && <Detail text={email.reason} locale={locale} />}
        </div>
      )}
      {/* Éteints, ou worker qui ne répond pas : la phrase ci-dessus le dit, pas de bouton. */}
      {refusal !== "off" && refusal !== "unknown" && (
        <EmailEssaiForm action={envoyerEmailEssai} waiting={waiting} label={t("admin.state.test.button")} />
      )}
      <div role="status" data-testid="email-essai" data-etat={test?.kind ?? "aucun"}>
        {test && <TestResult test={test} locale={locale} />}
      </div>
      {/* Même erreur déjà dans l'avertissement ci-dessus : écrite une seule fois (T73). */}
      {test?.kind === "failed" && !(email.kind === "failing" && email.error === test.error) && (
        <Detail text={test.error} locale={locale} />
      )}
      <p data-testid="place-libre" className={disk.low ? "font-semibold text-[#8F1A10]" : undefined}>
        {size === null ? t("admin.state.disk.unknown") : t(disk.low ? "admin.state.disk.low" : "admin.state.disk.free", { size })}
      </p>
    </section>
  );
}

function TestResult({ test, locale }: { test: EmailTestState; locale: Locale }) {
  if (test.kind === "waiting") return <p>{adminTranslator(locale)("admin.state.test.waiting")}</p>;
  const at = "at" in test ? test.at : test.requestedAt;
  return (
    <>
      <p className="font-medium text-prune-noir">
        <ParisTime
          locale={locale}
          text={formatTime(locale, at)}
          iso={at.toISOString()}
          template={`admin.state.test.${test.kind}`}
          parentheses={false}
        />
      </p>
      {test.kind === "partial" && (
        <p className="font-medium break-words text-[#8F1A10]">
          {adminTranslator(locale)("admin.state.test.rejected", { addresses: test.rejected })}
        </p>
      )}
    </>
  );
}

/** Détail technique replié (texte brut du worker, échappé par React). */
function Detail({ text, locale }: { text: string | null; locale: Locale }) {
  if (!text) return null;
  return (
    <details className="text-sm">
      <summary className="flex min-h-11 cursor-pointer items-center font-semibold">
        {adminTranslator(locale)("admin.technicalDetail")}
      </summary>
      <p className="break-words whitespace-pre-wrap">{text}</p>
    </details>
  );
}
