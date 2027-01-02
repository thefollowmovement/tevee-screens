// Textes de la page d'erreur imprévue (T40), à part des dictionnaires : Next
// charge `src/app/error.tsx` dans le navigateur avec CHAQUE page ; l'importer
// depuis `@/i18n` y ajouterait les deux dictionnaires complets.
// Parité des langues et jargon vérifiés par `src/i18n/error-page.t40.test.ts`.
import type { Locale } from "./locales";

export interface ErrorPageTexts {
  heading: string;
  text: string;
  retry: string;
  /** Pendant l'essai. */
  retrying: string;
  home: string;
}

export const ERROR_PAGE_TEXTS: Readonly<Record<Locale, ErrorPageTexts>> = {
  fr: {
    heading: "Cette page n'a pas pu s'afficher",
    text: "Un problème imprévu est survenu. Réessayez dans un instant. Si cela continue, prévenez l'équipe Tevee.",
    retry: "Réessayer",
    retrying: "Nouvel essai…",
    home: "Revenir à l'accueil",
  },
  en: {
    heading: "This page couldn't be displayed",
    text: "Something unexpected went wrong. Try again in a moment. If it keeps happening, let the Tevee team know.",
    retry: "Try again",
    retrying: "Trying again…",
    home: "Back to the home page",
  },
};
