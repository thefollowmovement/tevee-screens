import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { loadClientAlerts, type ClientAlertView } from "@/server/alerts/view";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Alertes — Tevee Screens" };

/**
 * Alertes du commerce : en cours, puis résolues depuis 7 jours. Uniquement
 * celles de ce commerce (garde d'accès), jamais les alertes réservées à
 * l'équipe Tevee ; textes tirés d'une liste fermée (pas de jargon technique).
 */
export default async function AlertesPage() {
  const session = await requireClientSpace();
  const alerts = await loadClientAlerts(session.ctx, new Date());

  return (
    <EspaceClient session={session}>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">Alertes</h1>
        <p className="text-[15px] text-[#5E4F59]">
          Heures de Paris.{" "}
          <Link
            href="/ecrans"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            Retour à mes écrans
          </Link>
        </p>
      </header>

      {/* Un seul conteneur nommé (pas de role="alert" : rien n'est lu d'un coup au chargement). */}
      <div role="region" aria-label="Alertes de votre commerce" className="flex flex-col gap-6">
        <section aria-labelledby="alertes-en-cours" className="flex flex-col gap-3">
          <h2 id="alertes-en-cours" className="text-xl font-bold">
            En cours
          </h2>
          {alerts.open.length === 0 ? (
            <p data-testid="aucune-alerte" className="rounded-xl bg-creme px-4 py-3 text-prune">
              Aucune alerte en cours : tout va bien.
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {alerts.open.map((alert) => (
                <AlertItem key={alert.id} alert={alert} />
              ))}
            </ul>
          )}
        </section>

        {alerts.recent.length > 0 && (
          <section aria-labelledby="alertes-recentes" className="flex flex-col gap-3">
            <h2 id="alertes-recentes" className="text-xl font-bold">
              Résolues ces 7 derniers jours
            </h2>
            <ul className="flex flex-col gap-3">
              {alerts.recent.map((alert) => (
                <AlertItem key={alert.id} alert={alert} />
              ))}
            </ul>
          </section>
        )}
      </div>
    </EspaceClient>
  );
}

function AlertItem({ alert }: { alert: ClientAlertView }) {
  const resolved = alert.resolvedAt !== null;
  return (
    <li
      data-testid="alerte-client"
      data-type={alert.type}
      className={`flex flex-col gap-1.5 rounded-2xl border px-5 py-4 ${
        resolved ? "border-[#ECE1E6] bg-white text-[#5E4F59]" : "border-[#F6C4BE] bg-[#FDE7E4] text-[#8F1A10]"
      }`}
    >
      <p className="min-w-0 text-[15px] font-semibold wrap-anywhere">{alert.text}</p>
      <p className="text-[13px]">
        Depuis le <time dateTime={alert.openedAtIso}>{alert.openedAt}</time>
        {resolved && alert.resolvedAtIso && (
          <>
            {" "}
            · résolue le <time dateTime={alert.resolvedAtIso}>{alert.resolvedAt}</time>
          </>
        )}
      </p>
      {alert.href && !resolved && (
        <Link
          href={alert.href}
          className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {alert.href === "/mediatheque" ? "Ouvrir la médiathèque" : "Voir l'écran"}
        </Link>
      )}
    </li>
  );
}
