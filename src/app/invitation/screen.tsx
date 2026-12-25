// Page publique du lien d'invitation (T107b2), commune à `/invitation`
// (jeton dans le fragment `#`) et à l'ancienne forme `/invitation/<jeton>`.
// Accessible sans être connecté (hors des pages protégées du proxy) ; aucun
// référent envoyé (proxy + balise meta).
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { LanguageSwitcher } from "@/components/language-switcher";
import { Logo } from "@/components/logo";
import { LOCALE_COOKIE, translate } from "@/i18n";
import { PASSWORD_MIN_LENGTH } from "@/server/auth/better-auth";
import { getRequestLocale } from "@/server/i18n/request";
import { choisirLangue } from "../connexion/actions";
import { InvitationClient } from "./invitation-client";

export async function invitationMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.invitation"), referrer: "no-referrer" };
}

/**
 * Contenu de la page, attendu par la page elle-même (comme les autres pages :
 * le rendu ne contient aucun composant asynchrone imbriqué).
 */
export async function invitationScreen(pathToken?: string) {
  const locale = await getRequestLocale();
  // Langue choisie sur la page (cookie) : elle fait foi ; sinon, celle de l'invitation.
  const localeChosen = (await cookies()).get(LOCALE_COOKIE) !== undefined;
  return (
    <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <Logo />
          <LanguageSwitcher locale={locale} action={choisirLangue} hideLegend />
        </div>
        <InvitationClient locale={locale} localeChosen={localeChosen} minLength={PASSWORD_MIN_LENGTH} {...(pathToken === undefined ? {} : { pathToken })} />
      </div>
    </main>
  );
}
