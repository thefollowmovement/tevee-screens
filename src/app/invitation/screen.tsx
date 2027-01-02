// Page publique du lien d'invitation (T107b2), commune à `/invitation`
// (jeton dans le fragment `#`) et à l'ancienne forme `/invitation/<jeton>`.
// Accessible sans être connecté (hors des pages protégées du proxy) ; aucun
// référent envoyé (proxy + balise meta).
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { isLocale, LOCALE_COOKIE, translate, type Locale } from "@/i18n";
import { PASSWORD_MIN_LENGTH } from "@/server/auth/better-auth";
import { getRequestLocale } from "@/server/i18n/request";
import { choisirLangue } from "../connexion/actions";
import { InvitationClient } from "./invitation-client";

/**
 * Langue de la page du lien (T159) : le cookie de langue (choix fait sur cette
 * page ou sur la connexion) fait foi s'il existe, MÊME si quelqu'un est déjà
 * connecté sur ce navigateur (la page sert à une autre personne : l'invitée) ;
 * sinon la langue de la requête, comme les autres pages. Puis, côté
 * navigateur et sans cookie, la langue de l'invitation. Un cookie vide ou qui
 * n'est pas une langue connue (`isLocale` : « de », « EN »…) compte comme
 * absent (T207). `getRequestLocale` (toutes les autres pages) ne change pas.
 */
async function invitationPageLocale(): Promise<{ locale: Locale; localeChosen: boolean }> {
  const chosen = (await cookies()).get(LOCALE_COOKIE)?.value;
  if (isLocale(chosen)) return { locale: chosen, localeChosen: true };
  return { locale: await getRequestLocale(), localeChosen: false };
}

export async function invitationMetadata(): Promise<Metadata> {
  const { locale } = await invitationPageLocale();
  return { title: translate(locale, "meta.invitation"), referrer: "no-referrer" };
}

/**
 * Contenu de la page, attendu par la page elle-même (comme les autres pages :
 * le rendu ne contient aucun composant asynchrone imbriqué).
 */
export async function invitationScreen(pathToken?: string) {
  // Langue choisie sur la page (cookie lisible) : elle fait foi ; sinon, celle de l'invitation.
  const { locale, localeChosen } = await invitationPageLocale();
  return (
    <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
        {/* Logo et sélecteur de langue dessinés par le composant du lien (T159) :
            le sélecteur montre la langue réellement affichée (celle de l'invitation sans cookie). */}
        <InvitationClient
          locale={locale}
          localeChosen={localeChosen}
          minLength={PASSWORD_MIN_LENGTH}
          languageAction={choisirLangue}
          {...(pathToken === undefined ? {} : { pathToken })}
        />
      </div>
    </main>
  );
}
