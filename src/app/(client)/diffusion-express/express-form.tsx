"use client";
// Formulaire « Diffusion express » (T10b2a) : trois étapes sur une seule page
// (visuel, écrans, durée), le récapitulatif et « Diffuser maintenant ».
//
// Tous les champs sont contrôlés et l'envoi passe par `onSubmit` (sans remise
// à zéro du formulaire) : après un refus, la saisie reste. Le récapitulatif est
// calculé dans le navigateur avec les mêmes fonctions pures que le serveur ;
// la fin réelle est recalculée par le serveur à l'envoi (son horloge).
import Link from "next/link";
import { startTransition, useActionState, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { ExpressEndMode } from "@/server/express/end-input";
import {
  CLOSING_END,
  closingPlan,
  closingRecap,
  closingRefusal,
  closingTimeLabel,
} from "@/server/express/closing-end";
import { endSummary, replacementParts, screensCountLabel } from "@/server/express/recap";
import { lancerDiffusion } from "./actions";
import { EXPRESS_FORM_IDLE, type ExpressFormField } from "./express-state";
import { choiceClass, inputClass, linkClass, primaryButton, sectionClass } from "./styles";

export interface ExpressFormMedia {
  id: string;
  name: string;
  type: "image" | "video";
  thumbnailUrl: string | null;
}

export interface ExpressFormScreen {
  id: string;
  name: string;
  restaurantId: string | null;
  state: "online" | "downloading" | "offline" | "missing";
  stateLabel: string;
  ready: boolean;
  notReadyReason: string | null;
  checkedByDefault: boolean;
}

export interface ExpressFormProps {
  espaceClientId: string;
  media: ExpressFormMedia[];
  screens: ExpressFormScreen[];
  /** `closingTime` : heure de fermeture « HH:MM » (absente ou `null` : pas remplie). */
  restaurants: { id: string; name: string; closingTime?: string | null }[];
  multiRestaurant: boolean;
  replacements: { mediaName: string; screenIds: string[] }[];
  defaults: { heureFin: string; dateFin: string; dateMin: string; dateMax: string };
  /** Heure du serveur au rendu (ISO) : point de départ du récapitulatif, mis à jour ensuite. */
  nowIso: string;
}

/** Durée du choix « 1 heure ». */
export const DEFAULT_DURATION_MINUTES = 60;

const END_CHOICES: readonly { value: ExpressEndMode; label: string }[] = [
  { value: "duree", label: "1 heure" },
  { value: "heure", label: "Jusqu'à une heure" },
  { value: "date", label: "Dates personnalisées" },
];

const STATE_STYLE: Record<ExpressFormScreen["state"], string> = {
  online: "bg-[#E2F3E6] text-[#17613A]",
  downloading: "bg-[#E2F3E6] text-[#17613A]",
  offline: "bg-[#EFE6EA] text-[#5E4F59]",
  missing: "bg-[#FDE7E4] text-[#A11A10]",
};

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} data-testid={`erreur-${id}`} className="text-sm font-semibold break-words text-[#A11A10]">
      {message}
    </p>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={sectionClass}>
      <h2 id={id} className="text-lg font-bold text-prune-noir">
        {n}. {title}
      </h2>
      {children}
    </section>
  );
}

/** Case « tout cocher » d'un groupe, avec l'état partiel visible (`indeterminate`). */
function GroupCheckbox({
  ids,
  checked,
  onToggle,
  testId,
  children,
}: {
  ids: readonly string[];
  checked: ReadonlySet<string>;
  onToggle: (ids: readonly string[], on: boolean) => void;
  testId: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const count = ids.filter((id) => checked.has(id)).length;
  const all = ids.length > 0 && count === ids.length;
  const partial = count > 0 && !all;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = partial;
  }, [partial]);
  return (
    <label className={`${choiceClass} font-semibold`}>
      <input
        ref={ref}
        type="checkbox"
        data-testid={testId}
        checked={all}
        disabled={ids.length === 0}
        onChange={() => onToggle(ids, !all)}
        className="size-5 shrink-0 accent-prune-noir"
      />
      <span className="min-w-0 flex-1 break-words">{children}</span>
      <span className="text-sm font-normal text-[#5E4F59]">
        {count} sur {ids.length}
      </span>
    </label>
  );
}

function ScreenOption({
  screen,
  checked,
  onToggle,
  describedBy,
}: {
  screen: ExpressFormScreen;
  checked: boolean;
  onToggle: (ids: readonly string[], on: boolean) => void;
  describedBy: string | undefined;
}) {
  const reasonId = useId();
  return (
    <li>
      <label className={choiceClass} data-testid="ecran-choix" data-ecran={screen.name}>
        <input
          type="checkbox"
          name="screenIds"
          value={screen.id}
          checked={screen.ready && checked}
          disabled={!screen.ready}
          onChange={(e) => onToggle([screen.id], e.target.checked)}
          aria-describedby={[screen.ready ? null : reasonId, describedBy ?? null].filter((x) => x !== null).join(" ") || undefined}
          className="size-5 shrink-0 accent-prune-noir"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-semibold break-words">{screen.name}</span>
          {!screen.ready && (
            <span id={reasonId} className="text-sm text-[#7A4300]">
              {screen.notReadyReason}
            </span>
          )}
        </span>
        <span data-testid="etat-ecran" className={`shrink-0 rounded-full px-3 py-0.5 text-[13px] font-semibold ${STATE_STYLE[screen.state]}`}>
          {screen.stateLabel}
        </span>
      </label>
    </li>
  );
}

/**
 * Horloge du récapitulatif : celle du serveur au rendu, puis, toutes les 30 s,
 * l'horloge du navigateur corrigée de l'écart serveur ↔ navigateur mesuré au
 * montage (un téléphone mal réglé ne change pas le « aujourd'hui / demain »).
 */
function useNow(nowIso: string): Date {
  const [now, setNow] = useState(() => new Date(nowIso));
  useEffect(() => {
    const offset = new Date(nowIso).getTime() - Date.now();
    const timer = setInterval(() => setNow(new Date(Date.now() + offset)), 30_000);
    return () => clearInterval(timer);
  }, [nowIso]);
  return now;
}

/**
 * Option « Jusqu'à la fermeture » (T10b2b). Un seul restaurant : « (23:30) »,
 * ou grisée avec la raison (pas d'heure → lien vers les réglages ; déjà fermé).
 * Plusieurs restaurants : active si au moins un restaurant coché ferme plus tard.
 */
function ClosingChoice(props: {
  checked: boolean;
  onChange: () => void;
  available: boolean;
  single: boolean;
  endsAt: Date | undefined;
  notSet: boolean;
}) {
  const { checked, onChange, available, single, endsAt, notSet } = props;
  const label = single && endsAt ? `Jusqu'à la fermeture (${closingTimeLabel(endsAt)})` : "Jusqu'à la fermeture";
  return (
    <div className="flex flex-col gap-1">
      <label className={`${choiceClass} ${available ? "" : "opacity-60"}`}>
        <input
          type="radio"
          name="fin"
          value={CLOSING_END}
          checked={checked && available}
          disabled={!available}
          onChange={onChange}
          className="size-5 shrink-0 accent-prune-noir"
        />
        <span className="font-semibold">{label}</span>
      </label>
      {!available && single && notSet && (
        <Link href="/reglages" className={linkClass}>
          Indiquer l&apos;heure de fermeture
        </Link>
      )}
      {!available && single && !notSet && <p className="text-sm text-[#5E4F59]">Le commerce est déjà fermé</p>}
    </div>
  );
}

export function ExpressForm(props: ExpressFormProps) {
  const { espaceClientId, media, screens, restaurants, multiRestaurant, replacements, defaults } = props;
  const [state, formAction, pending] = useActionState(lancerDiffusion, EXPRESS_FORM_IDLE);
  const [mediaId, setMediaId] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(screens.filter((s) => s.checkedByDefault).map((s) => s.id)),
  );
  const [fin, setFin] = useState<ExpressEndMode | typeof CLOSING_END>("duree");
  const [heureFin, setHeureFin] = useState(defaults.heureFin);
  const [dateFin, setDateFin] = useState(defaults.dateFin);
  const now = useNow(props.nowIso);
  const errors = state.errors;

  const ready = screens.filter((s) => s.ready);
  const checked = new Set(ready.filter((s) => selected.has(s.id)).map((s) => s.id));
  const screenName = new Map(screens.map((s) => [s.id, s.name]));
  const restaurantCount = new Set(
    ready.filter((s) => checked.has(s.id) && s.restaurantId !== null).map((s) => s.restaurantId),
  ).size;
  const chosenMedia = media.find((m) => m.id === mediaId);
  // « Jusqu'à la fermeture » (T10b2b) : fin de chaque restaurant coché (un seul restaurant : le sien).
  const single = !multiRestaurant;
  const closingRestaurants = single
    ? restaurants.slice(0, 1)
    : restaurants.filter((r) => ready.some((s) => checked.has(s.id) && s.restaurantId === r.id));
  const closing = closingPlan(
    closingRestaurants.map((r) => ({ id: r.id, name: r.name, closingTime: r.closingTime ?? null })),
    now,
  );
  const closingWarning = closingRefusal(closing, single);
  const closingAvailable = closing.ends.length > 0;
  const endText =
    fin === CLOSING_END
      ? closingRecap(closing, now, single)
      : endSummary({ fin, dureeMinutes: String(DEFAULT_DURATION_MINUTES), heureFin, dateFin }, now);
  const replaced = replacementParts(replacements, checked, screenName);

  function toggle(ids: readonly string[], on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => formAction(data));
  }

  const invalid = (field: ExpressFormField) => (errors[field] ? true : undefined);
  const describedBy = (field: ExpressFormField) => (errors[field] ? `champ-${field}` : undefined);
  const readyIds = (list: readonly ExpressFormScreen[]) => list.filter((s) => s.ready).map((s) => s.id);
  const groups = restaurants
    .map((r) => ({ ...r, screens: screens.filter((s) => s.restaurantId === r.id) }))
    .filter((g) => g.screens.length > 0);
  const known = new Set(groups.map((g) => g.id));
  const orphans = screens.filter((s) => s.restaurantId === null || !known.has(s.restaurantId));

  return (
    <form onSubmit={onSubmit} noValidate className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <div className="flex min-w-0 flex-col gap-6">
        <Step n={1} title="Quel visuel ?">
          {media.length === 0 ? (
            <div data-testid="visuels-vide" className="flex flex-col items-start gap-2 rounded-lg bg-creme p-4 text-prune">
              <p>Votre médiathèque n&apos;a pas encore de visuel prêt à diffuser.</p>
              <Link href="/mediatheque" className={linkClass}>
                Importer un visuel dans la médiathèque
              </Link>
            </div>
          ) : (
            <>
              <fieldset aria-describedby={describedBy("mediaId")} aria-invalid={invalid("mediaId")} className="min-w-0">
                <legend className="sr-only">Visuel à diffuser</legend>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {media.map((m) => (
                    <li key={m.id}>
                      <label className={choiceClass} data-testid="visuel-choix">
                        <input
                          type="radio"
                          name="mediaId"
                          value={m.id}
                          checked={mediaId === m.id}
                          onChange={() => setMediaId(m.id)}
                          className="size-5 shrink-0 accent-prune-noir"
                        />
                        {m.thumbnailUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session)
                          <img src={m.thumbnailUrl} alt="" className="h-11 w-20 shrink-0 rounded bg-prune-noir object-cover" />
                        ) : (
                          <span aria-hidden="true" className="flex h-11 w-20 shrink-0 items-center justify-center rounded bg-[#EFE6EA] text-xs text-[#6E5F69]">
                            {m.type === "video" ? "Vidéo" : "Image"}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 font-semibold break-words">
                          {m.name}
                          {m.type === "video" && <span className="block text-sm font-normal text-[#5E4F59]">Vidéo</span>}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
              <Link href="/mediatheque" className={`${linkClass} self-start text-sm`}>
                Importer un autre visuel
              </Link>
            </>
          )}
          <FieldError id="champ-mediaId" message={errors.mediaId} />
        </Step>

        <Step n={2} title="Sur quels écrans ?">
          {screens.length === 0 ? (
            <p data-testid="ecrans-vide" className="rounded-lg bg-creme p-4 text-prune">
              Aucun écran n&apos;est encore relié à votre espace : l&apos;équipe Tevee s&apos;en occupe.
            </p>
          ) : (
            <fieldset aria-describedby={describedBy("screenIds")} aria-invalid={invalid("screenIds")} className="flex min-w-0 flex-col gap-3">
              <legend className="sr-only">Écrans de la diffusion</legend>
              <p className="text-sm text-[#5E4F59]">Les écrans hors ligne ne sont pas cochés : ils n&apos;afficheraient rien tant qu&apos;ils sont éteints.</p>
              {multiRestaurant ? (
                <>
                  <GroupCheckbox ids={readyIds(screens)} checked={checked} onToggle={toggle} testId="tous-restaurants">
                    Tous les restaurants
                  </GroupCheckbox>
                  {groups.map((g) => (
                    <div key={g.id} data-testid="restaurant" data-restaurant={g.name} className="flex flex-col gap-2 rounded-xl border border-prune/15 p-2">
                      <GroupCheckbox ids={readyIds(g.screens)} checked={checked} onToggle={toggle} testId="tout-le-restaurant">
                        {g.name}{" "}
                        <span className="block text-sm font-normal text-[#5E4F59]">Tout le restaurant</span>
                      </GroupCheckbox>
                      <ul aria-label={`Écrans de ${g.name}`} className="flex flex-col gap-2 pl-4">
                        {g.screens.map((s) => (
                          <ScreenOption key={s.id} screen={s} checked={checked.has(s.id)} onToggle={toggle} describedBy={describedBy("screenIds")} />
                        ))}
                      </ul>
                    </div>
                  ))}
                  {orphans.length > 0 && (
                    <ul aria-label="Autres écrans" className="flex flex-col gap-2">
                      {orphans.map((s) => (
                        <ScreenOption key={s.id} screen={s} checked={checked.has(s.id)} onToggle={toggle} describedBy={describedBy("screenIds")} />
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <>
                  <GroupCheckbox ids={readyIds(screens)} checked={checked} onToggle={toggle} testId="tous-ecrans">
                    Tous les écrans
                  </GroupCheckbox>
                  <ul aria-label="Écrans" className="flex flex-col gap-2 pl-4">
                    {screens.map((s) => (
                      <ScreenOption key={s.id} screen={s} checked={checked.has(s.id)} onToggle={toggle} describedBy={describedBy("screenIds")} />
                    ))}
                  </ul>
                </>
              )}
              <p data-testid="compteur-ecrans" aria-live="polite" className="font-semibold text-prune-noir">
                {screensCountLabel(checked.size, restaurantCount, multiRestaurant)} sélectionné{checked.size > 1 ? "s" : ""}
              </p>
            </fieldset>
          )}
          <FieldError id="champ-screenIds" message={errors.screenIds} />
        </Step>

        <Step n={3} title="Pendant combien de temps ?">
          <fieldset aria-describedby={describedBy("fin")} className="flex min-w-0 flex-col gap-2">
            <legend className="sr-only">Fin de la diffusion</legend>
            {END_CHOICES.map((c) => (
              <label key={c.value} className={choiceClass}>
                <input
                  type="radio"
                  name="fin"
                  value={c.value}
                  checked={fin === c.value}
                  onChange={() => setFin(c.value)}
                  className="size-5 shrink-0 accent-prune-noir"
                />
                <span className="font-semibold">{c.label}</span>
              </label>
            ))}
            <ClosingChoice
              checked={fin === CLOSING_END}
              onChange={() => setFin(CLOSING_END)}
              available={closingAvailable}
              single={single}
              endsAt={single ? closing.ends[0]?.endsAt : undefined}
              notSet={single && closing.notSet.length > 0}
            />
          </fieldset>
          <FieldError id="champ-fin" message={errors.fin} />
          {fin === "duree" && (
            <>
              <input type="hidden" name="dureeMinutes" value={DEFAULT_DURATION_MINUTES} />
              <FieldError id="champ-dureeMinutes" message={errors.dureeMinutes} />
            </>
          )}
          {fin === "heure" && (
            <div className="flex flex-col gap-1">
              <label htmlFor="express-heure-fin" className="font-semibold">
                Heure de fin
              </label>
              <input
                id="express-heure-fin"
                type="time"
                name="heureFin"
                value={heureFin}
                onChange={(e) => setHeureFin(e.target.value)}
                aria-invalid={invalid("heureFin")}
                aria-describedby={describedBy("heureFin")}
                className={`${inputClass} self-start`}
              />
              <p className="text-sm text-[#5E4F59]">Si l&apos;heure est déjà passée aujourd&apos;hui, la diffusion s&apos;arrête demain à cette heure.</p>
              <FieldError id="champ-heureFin" message={errors.heureFin} />
            </div>
          )}
          {fin === "date" && (
            <div className="flex flex-col gap-1">
              <label htmlFor="express-date-fin" className="font-semibold">
                Fin (date et heure)
              </label>
              <input
                id="express-date-fin"
                type="datetime-local"
                name="dateFin"
                step={60}
                min={defaults.dateMin}
                max={defaults.dateMax}
                value={dateFin}
                onChange={(e) => setDateFin(e.target.value)}
                aria-invalid={invalid("dateFin")}
                aria-describedby={describedBy("dateFin")}
                className={`${inputClass} self-start`}
              />
              <p className="text-sm text-[#5E4F59]">Une diffusion express dure 7 jours au plus.</p>
              <FieldError id="champ-dateFin" message={errors.dateFin} />
            </div>
          )}
        </Step>
      </div>

      <aside aria-labelledby="titre-recap" className="flex flex-col gap-3 rounded-2xl bg-creme p-4 text-prune lg:sticky lg:top-4">
        <h2 id="titre-recap" className="text-lg font-bold text-prune-noir">
          Récapitulatif
        </h2>
        <dl data-testid="recapitulatif" className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="font-semibold">Visuel</dt>
          <dd data-testid="recap-visuel" className="break-words">
            {chosenMedia ? chosenMedia.name : "à choisir"}
          </dd>
          <dt className="font-semibold">Écrans</dt>
          <dd data-testid="recap-ecrans">{screensCountLabel(checked.size, restaurantCount, multiRestaurant)}</dd>
          <dt className="font-semibold">Début</dt>
          <dd>Maintenant</dd>
          <dt className="font-semibold">Fin</dt>
          <dd data-testid="recap-fin">{endText ?? "à préciser"}</dd>
        </dl>
        {fin === CLOSING_END && !single && closingWarning && (
          <p data-testid="recap-fermeture" className="rounded-lg bg-white/70 px-3 py-2 font-semibold break-words text-[#A11A10]">
            {closingWarning}
          </p>
        )}
        {replaced.length > 0 && (
          <p data-testid="recap-remplacement" className="rounded-lg bg-white/70 px-3 py-2 font-semibold break-words text-prune-noir">
            Remplacera la diffusion en cours sur : {replaced.join(" ; ")}
          </p>
        )}
        <p>Ensuite, chaque écran reprend automatiquement son contenu habituel.</p>
        <button type="submit" disabled={pending} className={`${primaryButton} w-full text-lg`}>
          {pending ? "Envoi en cours…" : "Diffuser maintenant"}
        </button>
        {state.status !== "idle" && state.message && (
          <p
            role={state.status === "error" ? "alert" : "status"}
            data-testid={state.status === "error" ? "erreur-formulaire" : "diffusion-demandee"}
            className={`rounded-lg px-3 py-2 font-semibold break-words ${
              state.status === "error" ? "bg-rose/15 text-prune-noir" : "bg-white text-prune"
            }`}
          >
            {state.message}
          </p>
        )}
      </aside>
    </form>
  );
}
