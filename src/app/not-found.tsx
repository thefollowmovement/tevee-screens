import type { Metadata } from "next";
import Link from "next/link";
import { MessagePage, primaryAction } from "@/components/message-page";
import { translate } from "@/i18n";
import { getRequestLocale } from "@/server/i18n/request";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.notFound") };
}

/**
 * Page « introuvable » (T40) : adresse inconnue et tout appel à `notFound()`
 * (écran, campagne, page admin…). Un seul fichier, à la racine, sans aucune
 * information sur l'élément demandé : la réponse est la même qu'il n'existe
 * pas ou qu'il appartienne à un autre client. « / » mène ensuite à la
 * connexion, à Mes écrans ou à l'espace admin.
 */
export default async function NotFound() {
  const locale = await getRequestLocale();
  return (
    <MessagePage heading={translate(locale, "notFoundPage.heading")} text={translate(locale, "notFoundPage.text")}>
      <Link href="/" prefetch={false} className={primaryAction}>
        {translate(locale, "notFoundPage.home")}
      </Link>
    </MessagePage>
  );
}
