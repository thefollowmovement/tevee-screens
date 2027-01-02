"use client";
// Lien d'invitation (T107b2) : le jeton est lu dans le fragment `#` de
// l'adresse (jamais envoyé au serveur par le navigateur), puis envoyé en POST
// (action serveur) pour lire l'état du lien et pour choisir le mot de passe.
import { useActionState, useEffect, useLayoutEffect, useState } from "react";
import { LanguageSwitcher } from "@/components/language-switcher";
import { Logo } from "@/components/logo";
import { translate, type Locale } from "@/i18n";
import { accepterInvitation, lireInvitation, type InvitationFormState, type InvitationLinkReason, type InvitationView } from "./actions";

/**
 * `sans_lien` (T160) : aucun jeton dans l'adresse ni déjà lu dans ce document
 * (page rechargée après l'effacement de l'adresse) ; le serveur n'est pas interrogé.
 */
export type InvitationDisplay = InvitationView | { state: "chargement" } | { state: "indisponible" } | { state: "sans_lien" };

const initialState: InvitationFormState = { status: "idle" };

const inputClass =
  "min-h-12 w-full rounded-xl border border-prune/25 bg-white px-4 text-base text-prune-noir placeholder:text-prune/45 focus:border-prune focus:outline-2 focus:outline-offset-1 focus:outline-rose";

/**
 * Lecture du fragment `#` : un jeton, rien (fragment vide ou fait seulement de
 * blancs, T160), ou un lien abîmé (fragment non vide que `decodeURIComponent`
 * refuse : `#%`, encodage cassé, T210). Ce qu'un outil de suivi colle APRÈS le
 * jeton (`?…` ou `&…`, T111) est ignoré : un jeton n'a jamais ces caractères.
 * Un jeton non vide n'est pas retouché, blancs compris (un jeton modifié reste
 * « inconnu » pour le serveur).
 */
function readHash(hash: string): { token: string } | "vide" | "illisible" {
  const raw = hash.replace(/^#/, "").split(/[?&]/, 1)[0] ?? "";
  let token: string;
  try {
    token = decodeURIComponent(raw);
  } catch {
    return "illisible";
  }
  return token.trim() === "" ? "vide" : { token };
}

/**
 * Dernier jeton lu dans ce document (T111, tour 2). L'adresse est effacée
 * après la lecture ; une action qui rafraîchit la page (choix de la langue)
 * peut alors redessiner `/invitation` sans `pathToken` et remonter le
 * composant à neuf : il relit ce jeton au lieu d'afficher « lien inconnu ».
 * Variable de module : elle disparaît avec le document (rechargement, nouvel
 * onglet), donc jamais de jeton venu d'un autre document (les tests simulent
 * un nouveau document en rechargeant le module, `vi.resetModules()`). Elle ne
 * sert que si ni le chemin ni le fragment ne donnent de jeton, et n'est jamais
 * remplacée par une chaîne vide.
 */
let lastReadToken = "";
/**
 * Lien abîmé lu dans ce document (T210) : gardé pour la même raison (mode
 * strict, page remontée après l'effacement de l'adresse). Ne sert que si aucun
 * jeton n'a jamais été lu dans ce document.
 */
let unreadableRead = false;

export function InvitationClient({
  locale,
  localeChosen,
  minLength,
  pathToken,
  languageAction,
}: {
  locale: Locale;
  localeChosen: boolean;
  /** Longueur minimale du mot de passe (règle de passwords.ts, donnée par le serveur). */
  minLength: number;
  pathToken?: string;
  /**
   * Action serveur du choix de la langue (T159). Donnée par la page : l'en-tête
   * (logo et sélecteur de langue) est alors dessiné ici, avec la langue
   * réellement affichée. Absente (tests de la partie lien seule) : pas d'en-tête.
   */
  languageAction?: (formData: FormData) => Promise<void>;
}) {
  const [{ token, view }, setLoaded] = useState<{ token: string; view: InvitationDisplay }>({ token: "", view: { state: "chargement" } });
  const [state, formAction, pending] = useActionState(accepterInvitation, initialState);
  useEffect(() => {
    // Chemin, puis fragment, puis jeton déjà lu dans ce document (le mode
    // strict de React relance l'effet sur une adresse déjà effacée ; une
    // action peut remonter la page sur `/invitation`).
    const fromHash = readHash(window.location.hash);
    const read = pathToken || (typeof fromHash === "object" ? fromHash.token : "") || lastReadToken;
    // Vide seulement si `lastReadToken` l'était déjà : jamais d'oubli d'un jeton lu.
    lastReadToken = read;
    if (fromHash === "illisible") unreadableRead = true;
    // T111 : le jeton ne reste ni dans la barre d'adresse (partage d'écran) ni
    // dans l'historique, ancienne forme `/invitation/<jeton>` comprise. Il reste
    // en mémoire (état de la page) pour l'envoi du formulaire. Si le navigateur
    // refuse (SecurityError…), la page continue : effacer l'adresse ne doit
    // jamais empêcher d'accepter l'invitation.
    try {
      window.history.replaceState(null, "", "/invitation");
    } catch {
      // adresse laissée telle quelle
    }
    let alive = true;
    // T160 : aucun jeton (page rechargée après l'effacement de l'adresse) →
    // « rouvrez le lien reçu par e-mail », sans demander l'état au serveur.
    // T210 : lien abîmé (fragment illisible) et aucun jeton lu → « lien
    // inconnu », comme le refus du serveur, sans l'interroger.
    const loading: Promise<InvitationDisplay> = read
      ? lireInvitation(read)
      : Promise.resolve(unreadableRead ? { state: "inconnue" } : { state: "sans_lien" });
    loading.then(
      (v) => alive && setLoaded({ token: read, view: v }),
      () => alive && setLoaded({ token: read, view: { state: "indisponible" } }),
    );
    return () => {
      alive = false;
    };
  }, [pathToken]);
  // Langue de la page : celle choisie sur la page, sinon celle de l'invitation.
  const shown = !localeChosen && view.state === "valide" ? view.locale : locale;
  // T159 : `<html lang>` (rendu par le layout avec la langue de la requête)
  // suit la langue affichée, puis reprend sa valeur d'avant au démontage.
  // `locale` est dans les dépendances pour relancer le nettoyage quand la
  // langue de la requête change (choix de la langue sur la page), même si la
  // langue affichée reste la même. Effet de mise en page : son nettoyage passe
  // AVANT la mise à jour de `<html lang>` par React, donc la valeur de React gagne.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.lang;
    if (previous === shown) return;
    root.lang = shown;
    return () => {
      root.lang = previous;
    };
  }, [shown, locale]);
  const panel = <InvitationPanel locale={shown} minLength={minLength} view={view} state={state} token={token} pending={pending} action={formAction} />;
  if (!languageAction) return panel;
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <Logo />
        <LanguageSwitcher locale={shown} action={languageAction} hideLegend />
      </div>
      {panel}
    </>
  );
}

const REASON_KEYS = {
  expiree: ["invitation.expired.title", "invitation.expired.text"],
  utilisee: ["invitation.used.title", "invitation.used.text"],
  remplacee: ["invitation.replaced.title", "invitation.replaced.text"],
  inconnue: ["invitation.unknown.title", "invitation.unknown.text"],
  sans_lien: ["invitation.noLink.title", "invitation.noLink.text"],
} as const satisfies Record<InvitationLinkReason | "sans_lien", readonly [string, string]>;

/** Affichage seul (testé sans navigateur) : un état du lien, ou le formulaire. */
export function InvitationPanel({
  locale,
  minLength,
  view,
  state,
  token,
  pending,
  action,
}: {
  locale: Locale;
  minLength: number;
  view: InvitationDisplay;
  state: InvitationFormState;
  token: string;
  pending: boolean;
  action: (formData: FormData) => void;
}) {
  if (view.state === "chargement") {
    return (
      <p role="status" className="text-prune/75">
        {translate(locale, "invitation.loading")}
      </p>
    );
  }
  if (view.state === "indisponible") {
    return (
      <p role="alert" data-etat="indisponible" className="rounded-xl bg-rose/15 px-4 py-3 font-medium text-prune-noir">
        {translate(locale, "invitation.unavailable")}
      </p>
    );
  }
  const reason: keyof typeof REASON_KEYS | null = state.status === "lien" ? state.reason : view.state === "valide" ? null : view.state;
  if (reason !== null) {
    const [title, text] = REASON_KEYS[reason];
    return (
      <div data-etat={reason} className="flex flex-col gap-4">
        <h1 className="text-3xl font-bold tracking-tight text-prune">{translate(locale, title)}</h1>
        <p className="text-prune/75">{translate(locale, text)}</p>
        <a
          href="/connexion"
          className="inline-flex min-h-12 items-center justify-center rounded-xl bg-rose px-5 text-lg font-bold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {translate(locale, "invitation.toLogin")}
        </a>
      </div>
    );
  }
  if (view.state !== "valide") return null;
  if (state.status === "signInFailed") {
    return (
      <div data-etat="acceptee" className="flex flex-col gap-4">
        <p role="alert" className="rounded-xl bg-rose/15 px-4 py-3 font-medium text-prune-noir">
          {state.message}
        </p>
        <a
          href="/connexion"
          className="inline-flex min-h-12 items-center justify-center rounded-xl bg-rose px-5 text-lg font-bold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {translate(locale, "invitation.toLogin")}
        </a>
      </div>
    );
  }
  const problem = state.status === "password" ? state : null;
  return (
    <div data-etat="valide" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight text-prune">{translate(locale, "invitation.heading")}</h1>
        <p className="text-prune/75">{translate(locale, view.team === true ? "invitation.helloTeam" : "invitation.hello", { name: view.name })}</p>
      </div>
      <form action={action} className="flex flex-col gap-5" noValidate>
        <input type="hidden" name="jeton" value={token} />
        <input type="hidden" name="langue" value={locale} />
        {problem && (
          <p role="alert" id="invitation-erreur" className="rounded-xl bg-rose/15 px-4 py-3 font-medium text-prune-noir">
            {problem.message}
          </p>
        )}
        <div className="flex flex-col gap-2">
          <label htmlFor="invitation-email" className="font-semibold text-prune">
            {translate(locale, "invitation.email")}
          </label>
          <input id="invitation-email" type="email" autoComplete="username" readOnly value={view.email} className={`${inputClass} bg-fond`} />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor="invitation-mot-de-passe" className="font-semibold text-prune">
            {translate(locale, "invitation.password")}
          </label>
          <input
            id="invitation-mot-de-passe"
            name="motDePasse"
            type="password"
            autoComplete="new-password"
            required
            aria-describedby="invitation-aide"
            aria-invalid={problem?.field === "new" ? true : undefined}
            className={inputClass}
          />
          <p id="invitation-aide" className="text-sm text-prune/75">
            {translate(locale, "invitation.passwordHelp", { min: minLength })}
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor="invitation-confirmation" className="font-semibold text-prune">
            {translate(locale, "invitation.confirm")}
          </label>
          <input
            id="invitation-confirmation"
            name="confirmation"
            type="password"
            autoComplete="new-password"
            required
            aria-invalid={problem?.field === "confirm" ? true : undefined}
            className={inputClass}
          />
        </div>
        <button
          type="submit"
          disabled={pending}
          className="min-h-12 rounded-xl bg-rose px-5 text-lg font-bold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-70"
        >
          {pending ? translate(locale, "invitation.submitting") : translate(locale, "invitation.submit")}
        </button>
      </form>
    </div>
  );
}
