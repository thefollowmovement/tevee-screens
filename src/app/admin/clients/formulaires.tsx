"use client";
// Formulaires de l'équipe Tevee : nouveau client, nouvel utilisateur, accès
// d'un compte à ses restaurants (T15c3). Le mot de passe initial d'un nouvel
// utilisateur n'existe que dans la réponse de l'action : il est affiché ici
// une seule fois (il disparaît au rechargement).
import { startTransition, useActionState, useEffect, useId, useState, type FormEvent } from "react";
import { RESTAURANT_FORM_IDLE } from "@/components/restaurant-form-state";
import { FormMessage } from "@/components/restaurant-settings-form";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import {
  creerClient,
  creerRestaurant,
  creerUtilisateur,
  inviterUtilisateur,
  reglerRestaurantsUtilisateur,
  type AdminFormState,
  type InviteFormState,
  type UserFormState,
} from "../gestion-actions";
import { darkButton, field, outlineButton } from "../styles";
import { InitialPasswordNotice, onPasswordRenewed } from "./mot-de-passe";

export interface RestaurantOption {
  id: string;
  name: string;
}

const choice =
  "flex min-h-11 items-center gap-3 rounded-lg px-2 text-base font-medium text-prune-noir hover:bg-creme has-focus-visible:outline-2 has-focus-visible:outline-prune-noir";
// Case de 20 px de large mais 44 px de haut : la zone mesurée reste ≥ 44 px (le navigateur la dessine centrée).
const box = "h-11 w-5 shrink-0 accent-prune-noir";

/**
 * Envoi sans la remise à zéro automatique de React : la saisie reste après un
 * refus. À mettre en `onSubmit` ; `action` reste sur le formulaire pour un
 * envoi avant le chargement du script.
 */
function submitKeepingInput(action: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
}

/**
 * « Accès à tous les restaurants » / « Seulement ces restaurants : » + une
 * case par restaurant (`acces` = `tous` | `limite`, cases `restaurantIds`).
 * Cocher une case choisit « Seulement ces restaurants » ; choisir « tous »
 * décoche les cases (l'action les ignore de toute façon).
 */
function RestaurantAccessFields({
  restaurants,
  initialLimited,
  initialIds,
  legend,
  locale,
}: {
  restaurants: readonly RestaurantOption[];
  initialLimited: boolean;
  initialIds: readonly string[];
  legend: string;
  locale: Locale;
}) {
  const t = adminTranslator(locale);
  const [limited, setLimited] = useState(initialLimited);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(initialLimited ? initialIds : []));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    setSelected(next);
    if (on) setLimited(true);
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="mb-1 text-sm font-semibold wrap-anywhere text-prune-noir">{legend}</legend>
      <label className={choice}>
        <input
          type="radio"
          name="acces"
          value="tous"
          checked={!limited}
          onChange={() => {
            setLimited(false);
            setSelected(new Set());
          }}
          className={box}
        />
        {t("admin.access.choiceAll")}
      </label>
      <label className={choice}>
        <input type="radio" name="acces" value="limite" checked={limited} onChange={() => setLimited(true)} className={box} />
        {t("admin.access.choiceLimited")}
      </label>
      <fieldset className="ml-8 flex min-w-0 flex-col gap-1">
        <legend className="sr-only">{t("admin.access.allowed")}</legend>
        {restaurants.map((r) => (
          <label key={r.id} className={choice} data-testid="choix-restaurant">
            <input
              type="checkbox"
              name="restaurantIds"
              value={r.id}
              checked={selected.has(r.id)}
              onChange={(e) => toggle(r.id, e.target.checked)}
              className={box}
            />
            <span className="min-w-0 break-words">{r.name}</span>
          </label>
        ))}
      </fieldset>
    </fieldset>
  );
}

/**
 * Accès d'un compte à ses restaurants, sur la page du client (T15c3).
 * Client à plusieurs restaurants : « Restaurants de ce compte » (repliable).
 * Client à un seul restaurant : rien, sauf pour un compte déjà limité, qui
 * peut être remis à l'accès complet (sans parler de restaurant).
 */
export function UserRestaurantsForm({
  clientId,
  user,
  restaurants,
  limited,
  restaurantIds,
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  user: { id: string; name: string };
  restaurants: readonly RestaurantOption[];
  limited: boolean;
  restaurantIds: readonly string[];
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(reglerRestaurantsUtilisateur, RESTAURANT_FORM_IDLE);
  // Sans la remise à zéro automatique de React (tour 2 du ticket) : elle
  // remettait les cases dans l'état du PREMIER affichage alors que l'accès
  // enregistré était autre, et un second envoi élargissait l'accès du gérant.
  const submit = submitKeepingInput(action);
  // Accès enregistré (relu par la page après chaque envoi) : s'il change, les cases repartent de lui.
  const savedKey = `${limited ? "limite" : "tous"}:${restaurantIds.join(",")}`;
  const hidden = (
    <>
      <input type="hidden" name="clientId" value={clientId} />
      <input type="hidden" name="userId" value={user.id} />
    </>
  );
  if (restaurants.length < 2) {
    if (!limited) return null;
    return (
      <form action={action} className="flex flex-col gap-2" aria-label={t("admin.access.of", { name: user.name })}>
        {hidden}
        <input type="hidden" name="acces" value="tous" />
        <button type="submit" disabled={pending} className={outlineButton}>
          {pending ? t("admin.saving") : t("admin.access.restoreFull")}
          <span className="sr-only">{srName(locale, user.name)}</span>
        </button>
        <FormMessage state={state} />
      </form>
    );
  }
  return (
    <details className="group rounded-xl border border-prune/15 bg-white" data-testid="acces-restaurants">
      <summary className="flex min-h-11 cursor-pointer items-center px-4 font-semibold text-prune-noir focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir">
        {t("admin.access.accountRestaurants")}
        <span className="sr-only">{srName(locale, user.name)}</span>
      </summary>
      <form
        action={action}
        onSubmit={submit}
        className="flex flex-col gap-3 px-4 pb-4"
        aria-label={t("admin.access.restaurantsOf", { name: user.name })}
      >
        {hidden}
        <RestaurantAccessFields
          key={savedKey}
          restaurants={restaurants}
          initialLimited={limited}
          initialIds={restaurantIds}
          legend={t("admin.access.of", { name: user.name })}
          locale={locale}
        />
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? t("admin.saving") : t("admin.access.save")}
        </button>
        <FormMessage state={state} />
      </form>
    </details>
  );
}

const idle = { status: "idle" } as const;

function ErrorMessage({ state }: { state: AdminFormState | UserFormState | InviteFormState }) {
  if (state.status !== "error") return null;
  return (
    <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
      {state.message}
    </p>
  );
}

export function NewClientForm({ locale = DEFAULT_LOCALE }: { locale?: Locale } = {}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState<AdminFormState, FormData>(creerClient, idle);
  const id = useId();
  return (
    <form
      action={action}
      // Refus : la saisie reste (T51). Réussite : la page du nouveau client s'ouvre.
      onSubmit={submitKeepingInput(action)}
      className="flex flex-col gap-3"
      aria-label={t("admin.newClient.form")}
    >
      <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
        {t("admin.newClient.name")}
        <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
      </label>
      <label htmlFor={`${id}-ville`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
        {t("admin.newClient.city")}
        <input id={`${id}-ville`} name="ville" type="text" maxLength={100} autoComplete="off" className={field} />
      </label>
      <button type="submit" disabled={pending} className={darkButton}>
        {pending ? t("admin.creating") : t("admin.newClient.submit")}
      </button>
      <ErrorMessage state={state} />
    </form>
  );
}

export function NewUserForm({
  clientId,
  clientName,
  restaurants = [],
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  clientName: string;
  /** Restaurants du client : choix de l'accès seulement s'il en a au moins deux (T15c3). */
  restaurants?: readonly RestaurantOption[];
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState<UserFormState, FormData>(creerUtilisateur, idle);
  const id = useId();
  // Compte créé : tous les champs repartent de zéro (vides, « Accès à tous les
  // restaurants »), sinon une case du compte précédent revenait toute seule
  // (T15c3). Refus : la saisie et les cases restent (T51).
  const [seen, setSeen] = useState(state);
  const [round, setRound] = useState(0);
  if (state !== seen) {
    setSeen(state);
    if (state.status === "created") setRound(round + 1);
  }
  // Un nouveau mot de passe a été donné à ce même utilisateur : celui de l'encadré ne marche plus (T78).
  const [outdated, setOutdated] = useState<UserFormState | null>(null);
  useEffect(
    () => onPasswordRenewed((email) => state.status === "created" && state.email === email && setOutdated(state)),
    [state],
  );
  return (
    <div className="flex flex-col gap-3">
      <form
        action={action}
        onSubmit={submitKeepingInput(action)}
        className="flex flex-col gap-3"
        aria-label={t("admin.newUser.form", { client: clientName })}
      >
        <input type="hidden" name="clientId" value={clientId} />
        <div key={round} className="flex min-w-0 flex-col gap-3">
          <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.newUser.name")}
            <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
          </label>
          <label htmlFor={`${id}-email`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.newUser.email")}
            <input
              id={`${id}-email`}
              name="email"
              type="email"
              required
              maxLength={254}
              autoComplete="off"
              className={field}
            />
          </label>
          <p className="text-sm wrap-anywhere text-prune/75">{t("admin.newUser.role", { client: clientName })}</p>
          {restaurants.length >= 2 && (
            <RestaurantAccessFields
              restaurants={restaurants}
              initialLimited={false}
              initialIds={[]}
              legend={t("admin.access.account")}
              locale={locale}
            />
          )}
        </div>
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? t("admin.creating") : t("admin.newUser.submit")}
        </button>
        <ErrorMessage state={state} />
      </form>
      {state.status === "created" && state !== outdated && (
        <InitialPasswordNotice
          title={t("admin.newUser.created", { name: state.name, email: state.email })}
          password={state.initialPassword}
          locale={locale}
        >
          {state.access && <p data-testid="acces-nouveau-compte" className="wrap-anywhere">{t("admin.newUser.access", { access: state.access })}</p>}
        </InitialPasswordNotice>
      )}
    </div>
  );
}

/** « Ajouter un restaurant » à un client (nom). */
export function NewRestaurantForm({
  clientId,
  clientName,
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  clientName: string;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(creerRestaurant, RESTAURANT_FORM_IDLE);
  const id = useId();
  const kept = state.status === "error" ? state.values?.nom : undefined;
  return (
    <form action={action} className="flex flex-col gap-3" aria-label={t("admin.newRestaurant.form", { client: clientName })}>
      <input type="hidden" name="clientId" value={clientId} />
      <div className="flex flex-wrap items-end gap-3">
        <label
          htmlFor={`${id}-nom`}
          className="flex min-w-0 flex-[2_1_14rem] flex-col gap-1.5 text-sm font-semibold text-prune-noir"
        >
          {t("admin.newRestaurant.name")}
          <input
            id={`${id}-nom`}
            name="nom"
            type="text"
            required
            maxLength={100}
            autoComplete="off"
            defaultValue={kept ?? ""}
            className={field}
          />
        </label>
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? t("admin.newRestaurant.adding") : t("admin.newRestaurant.submit")}
        </button>
      </div>
      <FormMessage state={state} />
    </form>
  );
}

/**
 * « Inviter par e-mail » (T107b1) : mêmes champs que « Nouvel utilisateur »
 * (nom, e-mail, restaurants) ; la personne choisit elle-même son mot de passe
 * par le lien de l'e-mail. Aucun lien ni jeton n'est montré ici.
 */
export function NewInvitationForm({
  clientId,
  clientName,
  restaurants = [],
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  clientName: string;
  restaurants?: readonly RestaurantOption[];
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState<InviteFormState, FormData>(inviterUtilisateur, idle);
  const id = useId();
  // Invitation créée : champs vidés ; refus : la saisie reste (comme NewUserForm).
  const [seen, setSeen] = useState(state);
  const [round, setRound] = useState(0);
  if (state !== seen) {
    setSeen(state);
    if (state.status === "invited") setRound(round + 1);
  }
  return (
    <div className="flex flex-col gap-3">
      <form
        action={action}
        onSubmit={submitKeepingInput(action)}
        className="flex flex-col gap-3"
        aria-label={t("admin.invite.form", { client: clientName })}
        data-testid="formulaire-invitation"
      >
        <input type="hidden" name="clientId" value={clientId} />
        <p className="text-sm text-prune/80">{t("admin.invite.help")}</p>
        <div key={round} className="flex min-w-0 flex-col gap-3">
          <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.newUser.name")}
            <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
          </label>
          <label htmlFor={`${id}-email`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
            {t("admin.newUser.email")}
            <input id={`${id}-email`} name="email" type="email" required maxLength={254} autoComplete="off" className={field} />
          </label>
          <p className="text-sm wrap-anywhere text-prune/75">{t("admin.newUser.role", { client: clientName })}</p>
          {restaurants.length >= 2 && (
            <RestaurantAccessFields
              restaurants={restaurants}
              initialLimited={false}
              initialIds={[]}
              legend={t("admin.access.account")}
              locale={locale}
            />
          )}
        </div>
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? t("admin.invite.sending") : t("admin.invite.submit")}
        </button>
        <ErrorMessage state={state} />
      </form>
      {state.status === "invited" && (
        <div role="status" data-testid="invitation-creee" className="flex flex-col gap-1 rounded-2xl border-2 border-prune-noir bg-creme p-4 text-prune-noir">
          <p className="font-bold wrap-anywhere">{t("admin.invite.created", { name: state.name, email: state.email })}</p>
          {state.access && <p className="wrap-anywhere">{t("admin.newUser.access", { access: state.access })}</p>}
        </div>
      )}
    </div>
  );
}
