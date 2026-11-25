"use client";
// Formulaires de l'équipe Tevee : nouveau client, nouvel utilisateur. Le mot
// de passe initial d'un nouvel utilisateur n'existe que dans la réponse de
// l'action : il est affiché ici une seule fois (il disparaît au rechargement).
import { useActionState, useId } from "react";
import { RESTAURANT_FORM_IDLE } from "@/components/restaurant-form-state";
import { FormMessage } from "@/components/restaurant-settings-form";
import { creerClient, creerRestaurant, creerUtilisateur, type AdminFormState, type UserFormState } from "../gestion-actions";
import { darkButton, field } from "../styles";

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

export function NewUserForm({ clientId, clientName }: { clientId: string; clientName: string }) {
  const [state, action, pending] = useActionState<UserFormState, FormData>(creerUtilisateur, idle);
  const id = useId();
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
