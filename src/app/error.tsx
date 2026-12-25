"use client";

import { useSyncExternalStore } from "react";
import { MessagePage, primaryAction, secondaryAction } from "@/components/message-page";
import { useRetry } from "@/components/use-retry";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { DEFAULT_LOCALE, parseLocale, type Locale } from "@/i18n/locales";

const noSubscription = () => () => undefined;
/** Langue posée par la mise en page racine sur `<html lang>` (une page d'erreur ne reçoit rien du serveur). */
const documentLocale = (): Locale => parseLocale(document.documentElement.lang);

/**
 * Page d'erreur imprévue (T40) : remplace toute page dont le rendu échoue.
 * L'erreur reçue n'est jamais affichée (Next l'écrit dans le journal du
 * serveur). `retry` redemande la page au serveur.
 */
export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  const locale = useSyncExternalStore(noSubscription, documentLocale, () => DEFAULT_LOCALE);
  const texts = ERROR_PAGE_TEXTS[locale];
  const { trying, tryAgain } = useRetry(retry);
  return (
    <MessagePage heading={texts.heading} text={texts.text} alert>
      <button type="button" data-retry-focus="retry" onClick={tryAgain} aria-disabled={trying} className={primaryAction}>
        {trying ? texts.retrying : texts.retry}
      </button>
      {/* Vrai chargement, pas `<Link>` : si l'accueil est lui-même la page en erreur, une navigation interne y resterait bloquée. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a href="/" className={secondaryAction}>
        {texts.home}
      </a>
    </MessagePage>
  );
}
