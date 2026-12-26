import type { ReactNode } from "react";
import { changerLangue } from "@/app/(client)/reglages/actions";
import { adminMenu, EspaceShell } from "@/components/espace-shell";
import { LanguageSwitcher } from "@/components/language-switcher";
import { DEFAULT_LOCALE, translate } from "@/i18n";
import { requireAdminSpace } from "@/server/auth/next";

/**
 * Espace admin : équipe Tevee seulement (un client reçoit une 404). Choix de
 * la langue en bas de chaque page (T16c1) : l'action de « Réglages », qui ne
 * change que la langue du compte connecté (`users.setOwnLocale`).
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  return (
    <EspaceShell
      menu={adminMenu(locale)}
      userName={session.user.name}
      subtitle={translate(locale, "shell.teveeTeam")}
      locale={locale}
    >
      {children}
      <section
        aria-labelledby="titre-langue-admin"
        data-testid="langue-admin"
        className="mt-6 flex flex-col gap-2 border-t border-prune/10 pt-6"
      >
        <h2 id="titre-langue-admin" className="text-base font-bold text-prune-noir">
          {translate(locale, "language.legend")}
        </h2>
        <p className="text-sm text-prune/75">{translate(locale, "language.settingsHelp")}</p>
        <LanguageSwitcher locale={locale} action={changerLangue} hideLegend />
      </section>
    </EspaceShell>
  );
}
