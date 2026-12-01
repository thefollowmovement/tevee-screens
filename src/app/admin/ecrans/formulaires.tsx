"use client";
// Formulaires de l'équipe Tevee sur un écran : attribuer (ou changer de
// client), retirer du client (confirmation dans une vraie boîte <dialog>),
// relancer une préparation en échec. Bouton désactivé pendant l'envoi ; le
// serveur refuse aussi le double envoi (état de l'écran renvoyé dans les
// champs cachés « attendu… »).
import { useActionState, useId, useRef } from "react";
import { FormMessage } from "@/components/restaurant-settings-form";
import { RESTAURANT_FORM_IDLE } from "@/components/restaurant-form-state";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator, srName } from "@/i18n/admin";
import {
  attribuerEcran,
  changerRestaurantEcran,
  relancerPreparation,
  retirerEcran,
  type AdminFormState,
} from "../gestion-actions";
import { darkButton, field, outlineButton, roseButton } from "../styles";

const idle: AdminFormState = { status: "idle" };

export interface ScreenExpectation {
  screenId: string;
  /** Client actuel de l'écran (null : non attribué). */
  clientId: string | null;
  /** Dernière tâche de préparation affichée (null : aucune). */
  latestJobId: string | null;
}

function Hidden({ expected }: { expected: ScreenExpectation }) {
  return (
    <>
      <input type="hidden" name="screenId" value={expected.screenId} />
      <input type="hidden" name="attenduClientId" value={expected.clientId ?? ""} />
      <input type="hidden" name="attenduTacheId" value={expected.latestJobId ?? ""} />
    </>
  );
}

function ErrorMessage({ state }: { state: AdminFormState }) {
  if (state.status !== "error") return null;
  return (
    <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
      {state.message}
    </p>
  );
}

/** Client proposé à l'attribution, avec ses restaurants. */
export interface AssignableClientOption {
  id: string;
  name: string;
  restaurants: { id: string; name: string }[];
}

/**
 * Attribuer un écran détecté à un client, ou le passer à un autre client.
 * Un seul menu, utilisable sans JavaScript : un client à un seul restaurant
 * est une simple option (son restaurant est pris d'office) ; un client à
 * plusieurs restaurants est un groupe d'options « Client — Restaurant »
 * (valeur « idClient:idRestaurant », vérifiée par la garde).
 * `defaultName` : nom proposé (nom connu de Xibo pour un écran détecté ;
 * vide pour un changement de client : le nom donné par l'ancien client ne
 * doit pas rester).
 */
export function AssignForm({
  expected,
  screenName,
  defaultName,
  clients,
  submitLabel,
  help,
  locale = DEFAULT_LOCALE,
}: {
  expected: ScreenExpectation;
  screenName: string;
  defaultName: string;
  clients: AssignableClientOption[];
  submitLabel: string;
  help?: string;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(attribuerEcran, idle);
  const id = useId();
  if (clients.length === 0) {
    return <p className="text-sm text-prune/80">{t("admin.assign.noClients")}</p>;
  }
  const withRestaurants = clients.some((c) => c.restaurants.length > 1);
  return (
    <form action={action} className="flex flex-col gap-3" aria-label={`${submitLabel}${srName(locale, screenName)}`}>
      <Hidden expected={expected} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-client`} className="text-sm font-semibold text-prune-noir">
          {withRestaurants ? t("admin.assign.clientAndRestaurant") : t("admin.assign.client")}
        </label>
        <select id={`${id}-client`} name="clientId" required defaultValue="" className={field}>
          <option value="" disabled>
            {withRestaurants ? t("admin.assign.chooseClientAndRestaurant") : t("admin.assign.chooseClient")}
          </option>
          {clients.map((c) =>
            c.restaurants.length > 1 ? (
              <optgroup key={c.id} label={c.name}>
                {c.restaurants.map((r) => (
                  <option key={r.id} value={`${c.id}:${r.id}`}>
                    {c.name} — {r.name}
                  </option>
                ))}
              </optgroup>
            ) : (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ),
          )}
        </select>
      </div>
      <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
        {t("admin.assign.displayName")}
        <input
          id={`${id}-nom`}
          name="nom"
          type="text"
          required
          maxLength={100}
          defaultValue={defaultName}
          autoComplete="off"
          className={field}
        />
      </label>
      <button type="submit" disabled={pending} className={darkButton}>
        {pending ? t("admin.sending") : submitLabel}
        <span className="sr-only">{srName(locale, screenName)}</span>
      </button>
      {help && <p className="text-xs text-prune/75">{help}</p>}
      <ErrorMessage state={state} />
    </form>
  );
}

/** « Retirer du client », avec confirmation. */
export function RemoveButton({
  expected,
  screenName,
  clientName,
  locale = DEFAULT_LOCALE,
}: {
  expected: ScreenExpectation;
  screenName: string;
  clientName: string;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(retirerEcran, idle);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  return (
    <div className="flex flex-col gap-2">
      <button type="button" className={outlineButton} disabled={pending} onClick={() => dialogRef.current?.showModal()}>
        {pending ? t("admin.remove.removing") : t("admin.screen.remove")}
        <span className="sr-only">{srName(locale, screenName)}</span>
      </button>
      <ErrorMessage state={state} />
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        className="m-auto w-[min(30rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
      >
        <h2 id={titleId} className="text-xl font-bold wrap-anywhere">
          {t("admin.remove.title", { screen: screenName, client: clientName })}
        </h2>
        <p className="mt-2 text-prune/80">{t("admin.remove.text")}</p>
        <form
          action={action}
          onSubmit={() => dialogRef.current?.close()}
          className="mt-5 flex flex-wrap justify-end gap-2"
        >
          <Hidden expected={expected} />
          <button type="button" className={outlineButton} onClick={() => dialogRef.current?.close()}>
            {t("admin.remove.cancel")}
          </button>
          <button type="submit" className={roseButton}>
            {t("admin.remove.confirm")}
          </button>
        </form>
      </dialog>
    </div>
  );
}

/** « Réessayer » après une préparation (ou un retrait) en échec. */
export function RetryButton({
  expected,
  screenName,
  locale = DEFAULT_LOCALE,
}: {
  expected: ScreenExpectation;
  screenName: string;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(relancerPreparation, idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <Hidden expected={expected} />
      <button type="submit" disabled={pending} className={roseButton}>
        {pending ? t("admin.retry.retrying") : t("admin.retry.submit")}
        <span className="sr-only">{srName(locale, screenName)}</span>
      </button>
      <ErrorMessage state={state} />
    </form>
  );
}

/**
 * Ranger un écran attribué dans un autre restaurant de son client (client à
 * plusieurs restaurants). Pas une nouvelle attribution : rien ne change sur
 * l'écran.
 */
export function MoveScreenForm({
  screenId,
  screenName,
  restaurantId,
  restaurants,
  locale = DEFAULT_LOCALE,
}: {
  screenId: string;
  screenName: string;
  /** Restaurant actuel de l'écran. */
  restaurantId: string | null;
  restaurants: { id: string; name: string }[];
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const [state, action, pending] = useActionState(changerRestaurantEcran, RESTAURANT_FORM_IDLE);
  const id = useId();
  return (
    <form action={action} className="flex min-w-0 flex-col gap-2" aria-label={t("admin.move.form", { name: screenName })}>
      <input type="hidden" name="screenId" value={screenId} />
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={`${id}-restaurant`} className="flex min-w-0 flex-col gap-1.5 text-sm font-semibold text-prune-noir">
          {t("admin.move.restaurant")}
          <select
            key={restaurantId ?? ""}
            id={`${id}-restaurant`}
            name="restaurantId"
            required
            defaultValue={restaurantId ?? ""}
            className={`${field} max-w-full md:max-w-xs`}
          >
            {restaurantId === null && (
              <option value="" disabled>
                {t("admin.move.choose")}
              </option>
            )}
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={pending} className={outlineButton}>
          {pending ? t("admin.sending") : t("admin.screen.changeRestaurant")}
          <span className="sr-only">{srName(locale, screenName)}</span>
        </button>
      </div>
      <FormMessage state={state} />
    </form>
  );
}
