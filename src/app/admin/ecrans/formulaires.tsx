"use client";
// Formulaires de l'équipe Tevee sur un écran : attribuer (ou changer de
// client), retirer du client (confirmation dans une vraie boîte <dialog>),
// relancer une préparation en échec. Bouton désactivé pendant l'envoi ; le
// serveur refuse aussi le double envoi (état de l'écran renvoyé dans les
// champs cachés « attendu… »).
import { useActionState, useId, useRef } from "react";
import { attribuerEcran, relancerPreparation, retirerEcran, type AdminFormState } from "../gestion-actions";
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

/**
 * Attribuer un écran détecté à un client, ou le passer à un autre client.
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
  clients: { id: string; name: string }[];
  submitLabel: string;
  help?: string;
}) {
  const [state, action, pending] = useActionState(attribuerEcran, idle);
  const id = useId();
  if (clients.length === 0) {
    return <p className="text-sm text-prune/80">Aucun client actif : créez d&apos;abord un client.</p>;
  }
  return (
    <form action={action} className="flex flex-col gap-3" aria-label={`${submitLabel} : ${screenName}`}>
      <Hidden expected={expected} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-client`} className="text-sm font-semibold text-prune-noir">
          Client
        </label>
        <select id={`${id}-client`} name="clientId" required defaultValue="" className={field}>
          <option value="" disabled>
            Choisir un client…
          </option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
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
