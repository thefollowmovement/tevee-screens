"use client";
// Formulaires de l'équipe Tevee : nouveau client, nouvel utilisateur, accès
// d'un compte à ses restaurants (T15c3). Le mot de passe initial d'un nouvel
// utilisateur n'existe que dans la réponse de l'action : il est affiché ici
// une seule fois (il disparaît au rechargement).
import { startTransition, useActionState, useId, useState, type FormEvent } from "react";
import { RESTAURANT_FORM_IDLE } from "@/components/restaurant-form-state";
import { FormMessage } from "@/components/restaurant-settings-form";
import {
  creerClient,
  creerRestaurant,
  creerUtilisateur,
  reglerRestaurantsUtilisateur,
  type AdminFormState,
  type UserFormState,
} from "../gestion-actions";
import { darkButton, field, outlineButton } from "../styles";

export interface RestaurantOption {
  id: string;
  name: string;
}

const choice =
  "flex min-h-11 items-center gap-3 rounded-lg px-2 text-base font-medium text-prune-noir hover:bg-creme has-focus-visible:outline-2 has-focus-visible:outline-prune-noir";
// Case de 20 px de large mais 44 px de haut : la zone mesurée reste ≥ 44 px (le navigateur la dessine centrée).
const box = "h-11 w-5 shrink-0 accent-prune-noir";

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
}: {
  restaurants: readonly RestaurantOption[];
  initialLimited: boolean;
  initialIds: readonly string[];
  legend: string;
}) {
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
      <legend className="mb-1 text-sm font-semibold text-prune-noir">{legend}</legend>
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
        Accès à tous les restaurants
      </label>
      <label className={choice}>
        <input type="radio" name="acces" value="limite" checked={limited} onChange={() => setLimited(true)} className={box} />
        Seulement ces restaurants :
      </label>
      <fieldset className="ml-8 flex min-w-0 flex-col gap-1">
        <legend className="sr-only">Restaurants autorisés</legend>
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
}: {
  clientId: string;
  user: { id: string; name: string };
  restaurants: readonly RestaurantOption[];
  limited: boolean;
  restaurantIds: readonly string[];
}) {
  const [state, action, pending] = useActionState(reglerRestaurantsUtilisateur, RESTAURANT_FORM_IDLE);
  // Envoi sans la remise à zéro automatique de React (tour 2 du ticket) : elle
  // remettait les cases dans l'état du PREMIER affichage alors que l'accès
  // enregistré était autre, et un second envoi élargissait l'accès du gérant.
  // `action` reste sur le formulaire pour un envoi avant le chargement du script.
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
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
      <form action={action} className="flex flex-col gap-2" aria-label={`Accès de ${user.name}`}>
        {hidden}
        <input type="hidden" name="acces" value="tous" />
        <button type="submit" disabled={pending} className={outlineButton}>
          {pending ? "Enregistrement…" : "Rétablir l'accès complet"}
          <span className="sr-only"> : {user.name}</span>
        </button>
        <FormMessage state={state} />
      </form>
    );
  }
  return (
    <details className="group rounded-xl border border-prune/15 bg-white" data-testid="acces-restaurants">
      <summary className="flex min-h-11 cursor-pointer items-center px-4 font-semibold text-prune-noir focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir">
        Restaurants de ce compte<span className="sr-only"> : {user.name}</span>
      </summary>
      <form
        action={action}
        onSubmit={submit}
        className="flex flex-col gap-3 px-4 pb-4"
        aria-label={`Restaurants de ${user.name}`}
      >
        {hidden}
        <RestaurantAccessFields
          key={savedKey}
          restaurants={restaurants}
          initialLimited={limited}
          initialIds={restaurantIds}
          legend={`Accès de ${user.name}`}
        />
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? "Enregistrement…" : "Enregistrer l'accès"}
        </button>
        <FormMessage state={state} />
      </form>
    </details>
  );
}

const idle = { status: "idle" } as const;

function ErrorMessage({ state }: { state: AdminFormState | UserFormState }) {
  if (state.status !== "error") return null;
  return (
    <p role="alert" className="rounded-lg bg-rose/15 px-3 py-2 text-sm font-medium text-prune-noir">
      {state.message}
    </p>
  );
}

export function NewClientForm() {
  const [state, action, pending] = useActionState<AdminFormState, FormData>(creerClient, idle);
  const id = useId();
  return (
    <form action={action} className="flex flex-col gap-3" aria-label="Nouveau client">
      <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
        Nom du commerce
        <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
      </label>
      <label htmlFor={`${id}-ville`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
        Ville (facultatif)
        <input id={`${id}-ville`} name="ville" type="text" maxLength={100} autoComplete="off" className={field} />
      </label>
      <button type="submit" disabled={pending} className={darkButton}>
        {pending ? "Création…" : "Créer le client"}
      </button>
      <ErrorMessage state={state} />
    </form>
  );
}

export function NewUserForm({
  clientId,
  clientName,
  restaurants = [],
}: {
  clientId: string;
  clientName: string;
  /** Restaurants du client : choix de l'accès seulement s'il en a au moins deux (T15c3). */
  restaurants?: readonly RestaurantOption[];
}) {
  const [state, action, pending] = useActionState<UserFormState, FormData>(creerUtilisateur, idle);
  const id = useId();
  // Après chaque envoi, React vide le formulaire : les choix d'accès repartent
  // aussi de zéro (« Accès à tous les restaurants », rien de coché), sinon une
  // case du compte précédent revenait toute seule (tour 2 du ticket).
  const [seen, setSeen] = useState(state);
  const [round, setRound] = useState(0);
  if (state !== seen) {
    setSeen(state);
    setRound(round + 1);
  }
  return (
    <div className="flex flex-col gap-3">
      <form action={action} className="flex flex-col gap-3" aria-label={`Nouvel utilisateur pour ${clientName}`}>
        <input type="hidden" name="clientId" value={clientId} />
        <label htmlFor={`${id}-nom`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
          Nom
          <input id={`${id}-nom`} name="nom" type="text" required maxLength={100} autoComplete="off" className={field} />
        </label>
        <label htmlFor={`${id}-email`} className="flex flex-col gap-1.5 text-sm font-semibold text-prune-noir">
          E-mail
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
        <p className="text-sm text-prune/75">Rôle : client (gère les écrans de {clientName}).</p>
        {restaurants.length >= 2 && (
          <RestaurantAccessFields
            key={round}
            restaurants={restaurants}
            initialLimited={false}
            initialIds={[]}
            legend="Accès du compte"
          />
        )}
        <button type="submit" disabled={pending} className={darkButton}>
          {pending ? "Création…" : "Créer l'utilisateur"}
        </button>
        <ErrorMessage state={state} />
      </form>
      {state.status === "created" && (
        <div
          role="status"
          data-testid="mot-de-passe-initial"
          className="flex flex-col gap-2 rounded-2xl border-2 border-prune-noir bg-creme p-4 text-prune-noir"
        >
          <p className="font-bold">
            Compte créé pour {state.name} ({state.email}).
          </p>
          {state.access && <p data-testid="acces-nouveau-compte">{state.access}.</p>}
          <p>
            Mot de passe initial :{" "}
            <code className="rounded bg-white px-2 py-1 font-mono text-base break-all select-all">{state.initialPassword}</code>
          </p>
          <p className="text-sm">
            Notez-le et transmettez-le à la personne : <strong>il ne sera plus affiché</strong>. Il n&apos;est
            enregistré nulle part en clair.
          </p>
        </div>
      )}
    </div>
  );
}

/** « Ajouter un restaurant » à un client (nom). */
export function NewRestaurantForm({ clientId, clientName }: { clientId: string; clientName: string }) {
  const [state, action, pending] = useActionState(creerRestaurant, RESTAURANT_FORM_IDLE);
  const id = useId();
  const kept = state.status === "error" ? state.values?.nom : undefined;
  return (
    <form action={action} className="flex flex-col gap-3" aria-label={`Ajouter un restaurant à ${clientName}`}>
      <input type="hidden" name="clientId" value={clientId} />
      <div className="flex flex-wrap items-end gap-3">
        <label
          htmlFor={`${id}-nom`}
          className="flex min-w-0 flex-[2_1_14rem] flex-col gap-1.5 text-sm font-semibold text-prune-noir"
        >
          Nom du nouveau restaurant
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
          {pending ? "Ajout…" : "Ajouter un restaurant"}
        </button>
      </div>
      <FormMessage state={state} />
    </form>
  );
}
