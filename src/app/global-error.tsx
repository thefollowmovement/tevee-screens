"use client";

import { primaryAction, secondaryAction } from "@/components/message-page";
import { Logo } from "@/components/logo";
import { useRetry } from "@/components/use-retry";
import { ERROR_PAGE_TEXTS } from "@/i18n/error-page";
import { LOCALES } from "@/i18n/locales";
import "./globals.css";

/**
 * Panne de la mise en page racine elle-même (T40) : ce fichier la remplace,
 * `<html>` compris. La langue de la personne n'est plus connue : français puis
 * anglais. Police du système (celle de Tevee est chargée par la mise en page).
 */
export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  const { trying, tryAgain } = useRetry(retry);
  return (
    <html lang="fr" className="h-full antialiased">
      <body className="flex min-h-full flex-col">
        <title>Tevee Screens</title>
        <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12 font-[Arial,sans-serif]">
          <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
            <Logo />
            {LOCALES.map((locale, index) => {
              const texts = ERROR_PAGE_TEXTS[locale];
              const Heading = index === 0 ? "h1" : "h2";
              return (
                <section key={locale} lang={locale} className="flex flex-col gap-3">
                  <div role="alert" className="flex flex-col gap-3">
                    <Heading className="text-2xl font-bold tracking-tight text-prune">{texts.heading}</Heading>
                    <p className="text-prune/80">{texts.text}</p>
                  </div>
                  <button type="button" data-retry-focus={locale} onClick={tryAgain} aria-disabled={trying} className={primaryAction}>
                    {trying ? texts.retrying : texts.retry}
                  </button>
                  {/* Vrai chargement : le routeur de Next n'est pas sûr ici. */}
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a href="/" className={secondaryAction}>
                    {texts.home}
                  </a>
                </section>
              );
            })}
          </div>
        </main>
      </body>
    </html>
  );
}
