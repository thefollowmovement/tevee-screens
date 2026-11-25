"use client";
// Formulaires de l'équipe Tevee sur un écran : attribuer (ou changer de
// client), retirer du client (confirmation dans une vraie boîte <dialog>),
// relancer une préparation en échec. Bouton désactivé pendant l'envoi ; le
// serveur refuse aussi le double envoi (état de l'écran renvoyé dans les
// champs cachés « attendu… »).
import { useActionState, useId, useRef } from "react";
import { FormMessage } from "@/components/restaurant-settings-form";
import { RESTAURANT_FORM_IDLE } from "@/components/restaurant-form-state";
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
}: {
  expected: ScreenExpectation;
  screenName: string;
  defaultName: string;
  clients: AssignableClientOption[];
  submitLabel: string;
  help?: string;
}) {
  const [state, action, pending] = useActionState(attribuerEcran, idle);
  const id = useId();
  if (clients.length === 0) {
    return <p className="text-sm text-prune/80">Aucun client actif : créez d&apos;abord un client.</p>;
  }
  const withRestaurants = clients.some((c) => c.restaurants.length > 1);
  return (
    <form action={action} className="flex flex-col gap-3" aria-label={`${submitLabel} : ${screenName}`}>
      <Hidden expected={expected} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-client`} className="text-sm font-semibold text-prune-noir">
          {withRestaurants ? "Client et restaurant" : "Client"}
        </label>
        <select id={`${id}-client`} name="clientId" required defaultValue="" className={field}>
          <option value="" disabled>
            {withRestaurants ? "Choisir un client et un restaurant…" : "Choisir un client…"}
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
        Nom affiché au client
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
        {pending ? "Envoi…" : submitLabel}
        <span className="sr-only"> : {screenName}</span>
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
}: {
  expected: ScreenExpectation;
  screenName: string;
  clientName: string;
}) {
  const [state, action, pending] = useActionState(retirerEcran, idle);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  return (
    <div className="flex flex-col gap-2">
      <button type="button" className={outlineButton} disabled={pending} onClick={() => dialogRef.current?.showModal()}>
        {pending ? "Retrait…" : "Retirer du client"}
        <span className="sr-only"> : {screenName}</span>
      </button>
      <ErrorMessage state={state} />
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        className="m-auto w-[min(30rem,calc(100vw-2rem))] rounded-2xl bg-white p-6 text-prune-noir shadow-xl backdrop:bg-prune-noir/60"
      >
        <h2 id={titleId} className="text-xl font-bold">
          Retirer « {screenName} » de {clientName} ?
        </h2>
        <p className="mt-2 text-prune/80">
          Le client ne verra plus cet écran. Ce qui passe dessus sera vidé et ses diffusions retirées ; l&apos;écran
          reviendra dans « Nouveaux écrans détectés ». Refusé s&apos;il est encore utilisé dans une campagne ou une
          diffusion express.
        </p>
        <form
          action={action}
          onSubmit={() => dialogRef.current?.close()}
          className="mt-5 flex flex-wrap justify-end gap-2"
        >
          <Hidden expected={expected} />
          <button type="button" className={outlineButton} onClick={() => dialogRef.current?.close()}>
            Annuler
          </button>
          <button type="submit" className={roseButton}>
            Oui, retirer l&apos;écran
          </button>
        </form>
      </dialog>
    </div>
  );
}

/** « Réessayer » après une préparation (ou un retrait) en échec. */
export function RetryButton({ expected, screenName }: { expected: ScreenExpectation; screenName: string }) {
  const [state, action, pending] = useActionState(relancerPreparation, idle);
  return (
    <form action={action} className="flex flex-col gap-2">
      <Hidden expected={expected} />
      <button type="submit" disabled={pending} className={roseButton}>
        {pending ? "Relance…" : "Réessayer"}
        <span className="sr-only"> : {screenName}</span>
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
}: {
  screenId: string;
  screenName: string;
  /** Restaurant actuel de l'écran. */
  restaurantId: string | null;
  restaurants: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(changerRestaurantEcran, RESTAURANT_FORM_IDLE);
  const id = useId();
  return (
    <form action={action} className="flex flex-col gap-2" aria-label={`Changer de restaurant : ${screenName}`}>
      <input type="hidden" name="screenId" value={screenId} />
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={`${id}-restaurant`} className="flex min-w-0 flex-col gap-1.5 text-sm font-semibold text-prune-noir">
          Restaurant
          <select
            key={restaurantId ?? ""}
            id={`${id}-restaurant`}
            name="restaurantId"
            required
            defaultValue={restaurantId ?? ""}
            className={field}
          >
            {restaurantId === null && (
              <option value="" disabled>
                Choisir un restaurant…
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
          {pending ? "Envoi…" : "Changer de restaurant"}
          <span className="sr-only"> : {screenName}</span>
        </button>
      </div>
      <FormMessage state={state} />
    </form>
  );
}
