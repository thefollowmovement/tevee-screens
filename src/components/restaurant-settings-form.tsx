"use client";
// Formulaire des réglages d'un restaurant (T15a2) : nom (facultatif à
// l'affichage) et heure de fermeture. Utilisé par la page du commerçant et
// par la page d'un client côté équipe Tevee, chacune avec SON action serveur.
// Fonctionne sans JavaScript (action serveur + état renvoyé dans la page).
import { useActionState, useId } from "react";
import { RESTAURANT_FORM_IDLE, type RestaurantFormState } from "./restaurant-form-state";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";
const field =
  "min-h-11 rounded-xl border border-prune/25 bg-white px-3 text-base font-normal text-prune-noir focus-visible:outline-2 focus-visible:outline-prune-noir";
const darkButton = `inline-flex min-h-11 items-center justify-center rounded-xl bg-prune-noir px-5 font-bold text-creme hover:bg-prune disabled:opacity-60 ${focus}`;
const outlineButton = `inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir bg-white px-5 font-semibold text-prune-noir hover:bg-creme disabled:opacity-60 ${focus}`;

export function FormMessage({ state }: { state: RestaurantFormState }) {
  if (state.status === "ok") {
    return (
      <p role="status" className="rounded-lg bg-[#E2F3E6] px-3 py-2 text-sm font-medium text-[#17613A]">
        {state.message}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
        {state.message}
      </p>
    );
  }
  return null;
}

export interface RestaurantSettings {
  id: string;
  name: string;
  /** « HH:MM » ou null (pas encore indiquée). */
  closingTime: string | null;
}

export function RestaurantSettingsForm({
  action,
  restaurant,
  showName,
  hidden = {},
  formLabel,
}: {
  action: (previous: RestaurantFormState, formData: FormData) => Promise<RestaurantFormState>;
  restaurant: RestaurantSettings;
  /** Champ « Nom » proposé (jamais pour un commerçant à un seul restaurant). */
  showName: boolean;
  /** Champs cachés en plus (ex. l'espace affiché). */
  hidden?: Record<string, string>;
  /** Nom accessible du formulaire. */
  formLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, RESTAURANT_FORM_IDLE);
  const id = useId();
  const values = state.status === "error" ? state.values : undefined;
  return (
    <form
      // Valeurs enregistrées changées : les champs repartent des nouvelles valeurs.
      key={`${restaurant.name}|${restaurant.closingTime ?? ""}`}
      action={formAction}
      aria-label={formLabel}
      className="flex flex-col gap-3"
    >
      <input type="hidden" name="restaurantId" value={restaurant.id} />
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <div className="flex flex-wrap items-end gap-3">
        {showName && (
          <label
            htmlFor={`${id}-nom`}
            className="flex min-w-0 flex-[2_1_14rem] flex-col gap-1.5 text-sm font-semibold text-prune-noir"
          >
            Nom
            <input
              id={`${id}-nom`}
              name="nom"
              type="text"
              required
              maxLength={100}
              autoComplete="off"
              defaultValue={values?.nom ?? restaurant.name}
              className={field}
            />
          </label>
        )}
        <label
          htmlFor={`${id}-fermeture`}
          className="flex min-w-0 flex-[1_1_9rem] flex-col gap-1.5 text-sm font-semibold text-prune-noir"
        >
          Heure de fermeture
          <input
            id={`${id}-fermeture`}
            name="fermeture"
            type="time"
            defaultValue={values?.fermeture ?? restaurant.closingTime ?? ""}
            className={field}
          />
        </label>
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? "Enregistrement…" : "Enregistrer"}
          {showName && <span className="sr-only"> : {restaurant.name}</span>}
        </button>
        {restaurant.closingTime !== null && (
          <button type="submit" name="effacer" value="1" disabled={pending} className={outlineButton}>
            Effacer l&apos;heure
            {showName && <span className="sr-only"> : {restaurant.name}</span>}
          </button>
        )}
      </div>
      <FormMessage state={state} />
    </form>
  );
}
