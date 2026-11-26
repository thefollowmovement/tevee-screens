"use client";
// Formulaire « Nouvelle campagne / modifier une campagne » (T09c), dans
// l'ordre de la maquette : 1. Nom ; 2. Quels designs ? ; 3. Sur quels écrans ? ;
// 4. Quand ? ; 5. Comment ? — et le panneau « En clair ».
//
// Tous les champs sont contrôlés et l'envoi passe par `onSubmit` (sans remise
// à zéro automatique du formulaire) : après un refus, la saisie reste.
// Le panneau « En clair » utilise les mêmes fonctions pures que le serveur
// (`validateCampaignRule`, `describeCampaign`, `weekPreview` qui s'appuie sur
// `occurrences`) : rien n'est envoyé pour l'afficher.
import Link from "next/link";
import { startTransition, useActionState, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { describeCampaign } from "@/server/campaigns/describe";
import { MESSAGES, validateCampaignRule, type CampaignRuleField } from "@/server/campaigns/validate";
import { weekPreview, type WeekPreview } from "@/server/campaigns/week-preview";
import { screensCountLabel } from "@/server/express/recap";
import { checkedIds, checkedRestaurantCount, fullyCheckedRestaurants, ScreenPicker, type PickerScreen } from "@/components/screen-picker";
import { enregistrerCampagne } from "./actions";
import { FORM_IDLE } from "./campaign-state";
import { primaryButton, secondaryButton } from "./row-actions";

export interface FormValues {
  name: string;
  mediaIds: string[];
  screenIds: string[];
  frequency: "once" | "daily" | "weekdays";
  weekdays: number[];
  allDay: boolean;
  startTime: string;
  endTime: string;
  startDate: string;
  endDate: string;
  mode: "replace" | "rotation";
}

export interface FormChoices {
  media: { id: string; name: string; type: "image" | "video"; thumbnailUrl: string | null; ready: boolean }[];
  /** `restaurantId` absent : écran sans restaurant (regroupé à part si le client a plusieurs restaurants). */
  screens: { id: string; name: string; restaurantId?: string | null }[];
  /** Restaurants du client qui ont des écrans (T15b1) ; absent : aucun. */
  restaurants?: { id: string; name: string }[];
  /** Le client a au moins deux restaurants : choix des écrans par restaurant (absent : non). */
  multiRestaurant?: boolean;
}

const WEEKDAYS = [
  { n: 1, short: "L", long: "lundi" },
  { n: 2, short: "M", long: "mardi" },
  { n: 3, short: "M", long: "mercredi" },
  { n: 4, short: "J", long: "jeudi" },
  { n: 5, short: "V", long: "vendredi" },
  { n: 6, short: "S", long: "samedi" },
  { n: 7, short: "D", long: "dimanche" },
] as const;

const inputClass =
  "min-h-11 rounded-lg border border-prune/30 bg-white px-3 text-prune-noir focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose aria-[invalid=true]:border-[#A11A10]";
const sectionClass = "flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4";
const smallButton =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-prune/30 bg-white px-3 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-40";
const choiceClass =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-prune/20 bg-fond px-3 py-2 has-[:checked]:border-prune-noir has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-rose";

/** Fin « jusqu'à minuit » : 24:00 (fin du jour, même règle que la validation). */
const MIDNIGHT = "24:00";

/** Champs du « quand » : changer l'un d'eux ramène l'aperçu sur sa semaine de départ. */
const TIMING_KEYS: readonly (keyof FormValues)[] = ["frequency", "weekdays", "allDay", "startTime", "endTime", "startDate", "endDate"];
/** Champs reliés au message global du « quand » (« Cette campagne serait déjà terminée. »). */
const WHEN_FIELDS: readonly CampaignRuleField[] = ["startDate", "endDate", "startTime", "endTime"];

/** « (tout le restaurant Bastille et tout le restaurant Nation) », vide si aucun restaurant entier. */
function wholeRestaurants(names: readonly string[]): string {
  if (names.length === 0) return "";
  const parts = names.map((n) => `tout le restaurant ${n}`);
  const text = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} et ${parts[parts.length - 1]!}`;
  return ` (${text})`;
}

/** Aperçu de la semaine (T09d) : sept jours en texte, une barre décorative, navigation. */
function WeekPreviewPanel({
  preview,
  emptyMessage,
  offset,
  onMove,
}: {
  preview: WeekPreview | null;
  emptyMessage: string;
  offset: number;
  onMove: (delta: -1 | 1) => void;
}) {
  return (
    <section aria-labelledby="titre-apercu" className="flex flex-col gap-2 border-t border-prune/15 pt-3">
      <h3 id="titre-apercu" className="font-bold">
        Aperçu de la semaine
      </h3>
      {preview === null ? (
        <p data-testid="apercu-vide" className="text-prune/70">
          {emptyMessage}
        </p>
      ) : (
        <>
          <p data-testid="apercu-titre" aria-live="polite" className="font-semibold">
            {preview.title}
            {preview.current ? " (cette semaine)" : ""}
          </p>
          {preview.ended && offset === 0 && <p className="text-sm">Cette campagne est terminée : voici sa dernière semaine de diffusion.</p>}
          <ul data-testid="apercu-semaine" aria-label={preview.title} className="flex flex-col gap-1">
            {preview.days.map((d) => (
              <li key={d.day} data-testid="apercu-jour" className="flex flex-col gap-1 rounded-lg bg-white/70 px-3 py-2">
                <span className="flex flex-wrap justify-between gap-x-3">
                  <span className="font-semibold">
                    {d.label}
                    <span className="sr-only"> : </span>
                  </span>
                  <span className={d.slots.length > 0 ? "font-semibold" : "text-prune/70"}>
                    {d.slots.length > 0 ? d.slots.join(", ") : "rien"}
                  </span>
                </span>
                <span aria-hidden="true" className="relative h-2 overflow-hidden rounded-full bg-prune/10">
                  {d.segments.map((seg) => (
                    <span
                      key={`${seg.from}-${seg.to}`}
                      className="absolute inset-y-0 rounded-full bg-rose"
                      style={{ left: `${(seg.from / 1440) * 100}%`, width: `${((seg.to - seg.from) / 1440) * 100}%` }}
                    />
                  ))}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={!preview.canGoBack} onClick={() => onMove(-1)} className={smallButton}>
              Semaine précédente
            </button>
            <button type="button" disabled={!preview.canGoForward} onClick={() => onMove(1)} className={smallButton}>
              Semaine suivante
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} data-testid={`erreur-${id}`} className="text-sm font-semibold text-[#A11A10]">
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

export function CampaignForm({
  espaceClientId,
  campaignId,
  initial,
  choices,
  missingMedia,
}: {
  espaceClientId: string;
  /** Absent : nouvelle campagne. */
  campaignId?: string;
  initial: FormValues;
  choices: FormChoices;
  /** Designs de la campagne qui ne sont plus dans la médiathèque (nom inconnu). */
  missingMedia?: readonly string[];
}) {
  const [state, formAction, pending] = useActionState(enregistrerCampagne, FORM_IDLE);
  const [values, setValues] = useState<FormValues>(initial);
  const [noEndDate, setNoEndDate] = useState(initial.frequency !== "once" && initial.endDate === "");
  const [announce, setAnnounce] = useState("");
  const [weekOffset, setWeekOffset] = useState(0);
  const listRef = useRef<HTMLOListElement>(null);
  // Heure de fin saisie avant de cocher « Jusqu'à minuit », remise si on décoche.
  const endTimeBeforeMidnight = useRef(initial.endTime === MIDNIGHT ? "" : initial.endTime);
  const errors = state.errors;
  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    if (TIMING_KEYS.includes(key)) setWeekOffset(0);
  };

  const mediaById = new Map(choices.media.map((m) => [m.id, m]));
  const screenNameById = new Map(choices.screens.map((s) => [s.id, s.name]));
  // Choix des écrans par restaurant (T15b1) : tous les écrans du client sont cochables.
  const pickerScreens: PickerScreen[] = choices.screens.map((s) => ({ id: s.id, name: s.name, restaurantId: s.restaurantId ?? null }));
  const restaurants = choices.restaurants ?? [];
  const multiRestaurant = choices.multiRestaurant === true;
  const selectedScreens = new Set(values.screenIds);
  const screenCount = checkedIds(pickerScreens, selectedScreens).size;
  const screensSummary =
    screenCount === 0
      ? null
      : `${screensCountLabel(screenCount, checkedRestaurantCount(pickerScreens, selectedScreens), multiRestaurant)}${
          multiRestaurant ? wholeRestaurants(fullyCheckedRestaurants(pickerScreens, restaurants, selectedScreens)) : ""
        }`;
  const once = values.frequency === "once";
  const untilMidnight = values.endTime === MIDNIGHT;
  const endDate = !once && noEndDate ? "" : values.endDate;

  // Phrase « En clair » : dès que le « quand » et le « comment » sont valides
  // (le nom, les designs et les écrans n'y changent rien, ils sont contrôlés à l'envoi).
  const now = new Date();
  const check = validateCampaignRule(
    {
      name: "campagne",
      frequency: values.frequency,
      weekdays: values.frequency === "weekdays" ? values.weekdays : [],
      allDay: values.allDay,
      startTime: values.allDay ? null : values.startTime,
      endTime: values.allDay ? null : values.endTime,
      startDate: values.startDate,
      endDate: endDate === "" ? null : endDate,
      mode: values.mode,
    },
    now,
    { creating: campaignId === undefined },
  );
  const sentence = check.ok
    ? describeCampaign(check.rule, {
        screenNames: values.screenIds.map((id) => screenNameById.get(id)).filter((n): n is string => n !== undefined),
        mediaCount: values.mediaIds.length,
      })
    : null;
  // Aperçu de la semaine : mêmes créneaux que ceux envoyés aux écrans (`occurrences`).
  const preview = check.ok ? weekPreview(check.rule, now, weekOffset) : null;
  const onlyAlreadyEnded = !check.ok && Object.keys(check.errors).length === 1 && check.errors.endDate === MESSAGES.alreadyEnded;
  const previewEmpty = onlyAlreadyEnded
    ? "Cette campagne serait déjà terminée : choisissez des dates à venir pour voir l'aperçu."
    : "L'aperçu s'affichera quand les dates et heures seront complètes.";

  function toggleScreens(ids: readonly string[], on: boolean) {
    const current = values.screenIds;
    set("screenIds", on ? [...current, ...ids.filter((id) => !current.includes(id))] : current.filter((id) => !ids.includes(id)));
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => formAction(data));
  }

  function move(index: number, delta: -1 | 1) {
    const ids = [...values.mediaIds];
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    set("mediaIds", ids);
    const name = mediaById.get(ids[target]!)?.name ?? "Design";
    setAnnounce(`« ${name} » est maintenant en position ${target + 1} sur ${ids.length}.`);
    // Le focus reste sur le même bouton du design déplacé.
    const which = delta === -1 ? "monter" : "descendre";
    requestAnimationFrame(() => {
      const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-move]") ?? [])].filter(
        (b) => b.dataset.media === ids[target] && !b.disabled,
      );
      (buttons.find((b) => b.dataset.move === which) ?? buttons[0])?.focus();
    });
  }

  function remove(id: string) {
    set(
      "mediaIds",
      values.mediaIds.filter((x) => x !== id),
    );
    setAnnounce(`« ${mediaById.get(id)?.name ?? "Design"} » a été retiré de la campagne.`);
  }

  function add(id: string) {
    if (values.mediaIds.includes(id)) return;
    set("mediaIds", [...values.mediaIds, id]);
    setAnnounce(`« ${mediaById.get(id)?.name ?? "Design"} » a été ajouté en position ${values.mediaIds.length + 1}.`);
  }

  // « Cette campagne serait déjà terminée. » concerne tout le « quand » (la date de
  // fin peut être vide ou désactivée) : affiché sous la section « Quand ? » et
  // relié aux champs de dates et d'heures.
  const whenError = errors.endDate === MESSAGES.alreadyEnded ? errors.endDate : undefined;
  const fieldError = (field: CampaignRuleField) => (field === "endDate" && whenError ? undefined : errors[field]);
  const invalid = (field: CampaignRuleField) => (fieldError(field) ? true : undefined);
  const describedBy = (field: CampaignRuleField) =>
    [fieldError(field) ? `champ-${field}` : null, whenError && WHEN_FIELDS.includes(field) ? "champ-quand" : null]
      .filter((x) => x !== null)
      .join(" ") || undefined;
  const available = choices.media.filter((m) => !values.mediaIds.includes(m.id));

  return (
    <form onSubmit={onSubmit} noValidate className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      {campaignId && <input type="hidden" name="campaignId" value={campaignId} />}
      {values.mediaIds.map((id) => (
        <input key={id} type="hidden" name="mediaIds" value={id} />
      ))}
      <input type="hidden" name="endDate" value={endDate} />

      <div className="flex min-w-0 flex-col gap-6">
        {state.status === "error" && state.message && (
          <p role="alert" data-testid="erreur-formulaire" className="rounded-lg bg-rose/15 px-4 py-3 font-semibold break-words text-prune-noir">
            {state.message}
          </p>
        )}

        <Step n={1} title="Nom">
          <label htmlFor="campagne-nom" className="font-semibold">
            Nom de la campagne
          </label>
          <input
            id="campagne-nom"
            name="name"
            value={values.name}
            onChange={(e) => set("name", e.target.value)}
            maxLength={200}
            aria-invalid={invalid("name")}
            aria-describedby={describedBy("name")}
            className={inputClass}
          />
          <FieldError id="champ-name" message={errors.name} />
        </Step>

        <Step n={2} title="Quels designs ?">
          <p className="text-sm text-[#5E4F59]">Ils passent l&apos;un après l&apos;autre, dans cet ordre.</p>
          <p className="sr-only" aria-live="polite">
            {announce}
          </p>
          {values.mediaIds.length === 0 ? (
            <p className="rounded-lg bg-fond px-3 py-2 text-sm text-[#5E4F59]">Aucun design choisi pour l&apos;instant.</p>
          ) : (
            <ol ref={listRef} aria-label="Designs choisis, dans l'ordre" className="flex flex-col gap-2">
              {values.mediaIds.map((id, index) => {
                const media = mediaById.get(id);
                const name = media?.name ?? (missingMedia?.includes(id) ? "Design supprimé de la médiathèque" : "Design indisponible");
                return (
                  <li key={id} data-testid="design-choisi" className="flex flex-wrap items-center gap-2 rounded-lg bg-fond p-2">
                    <span className="w-6 text-center font-bold">{index + 1}</span>
                    {media?.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session)
                      <img src={media.thumbnailUrl} alt="" className="h-11 w-20 rounded bg-prune-noir object-cover" />
                    ) : null}
                    <span className="min-w-0 flex-1 break-words font-semibold">
                      {name}
                      {media && !media.ready && <span className="block text-sm font-normal text-[#7A4300]">Pas encore prêt</span>}
                    </span>
                    <button
                      type="button"
                      data-media={id}
                      data-move="monter"
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                      aria-label={`Monter « ${name} » d'une place`}
                      className={smallButton}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      data-media={id}
                      data-move="descendre"
                      disabled={index === values.mediaIds.length - 1}
                      onClick={() => move(index, 1)}
                      aria-label={`Descendre « ${name} » d'une place`}
                      className={smallButton}
                    >
                      ↓
                    </button>
                    <button type="button" onClick={() => remove(id)} aria-label={`Retirer « ${name} » de la campagne`} className={smallButton}>
                      Retirer
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
          <FieldError id="champ-mediaIds" message={errors.mediaIds} />
          <div className="flex flex-col gap-2 rounded-lg border border-prune/20 pt-3">
            <h3 className="px-3 font-semibold">Ajouter un design de ma médiathèque</h3>
            {available.length === 0 ? (
              <p className="px-3 pb-3 text-sm text-[#5E4F59]">
                {choices.media.length === 0 ? (
                  <>
                    Votre médiathèque est vide.{" "}
                    <Link href="/mediatheque" className="font-semibold underline underline-offset-2">
                      Importer un design
                    </Link>
                  </>
                ) : (
                  "Tous vos designs sont déjà dans la campagne."
                )}
              </p>
            ) : (
              <ul aria-label="Ma médiathèque" className="flex flex-col gap-2 px-3 pb-3">
                {available.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-2">
                    {m.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session)
                      <img src={m.thumbnailUrl} alt="" className="h-11 w-20 rounded bg-prune-noir object-cover" />
                    ) : null}
                    <span className="min-w-0 flex-1 break-words">
                      {m.name}
                      <span className="block text-sm text-[#5E4F59]">
                        {m.type === "video" ? "Vidéo" : "Image"}
                        {!m.ready && " · pas encore prêt"}
                      </span>
                    </span>
                    {m.ready ? (
                      <button type="button" onClick={() => add(m.id)} aria-label={`Ajouter « ${m.name} » à la campagne`} className={smallButton}>
                        Ajouter
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Step>

        <Step n={3} title="Sur quels écrans ?">
          {choices.screens.length === 0 ? (
            <p className="text-sm text-[#5E4F59]">Vous n&apos;avez pas encore d&apos;écran : l&apos;équipe Tevee doit d&apos;abord l&apos;installer.</p>
          ) : (
            <fieldset aria-describedby={describedBy("screenIds")} className="flex min-w-0 flex-col gap-2">
              <legend className="sr-only">Écrans de la campagne</legend>
              <ScreenPicker
                screens={pickerScreens}
                restaurants={restaurants}
                multiRestaurant={multiRestaurant}
                selected={selectedScreens}
                onToggle={toggleScreens}
                describedBy={describedBy("screenIds")}
              />
            </fieldset>
          )}
          <FieldError id="champ-screenIds" message={errors.screenIds} />
        </Step>

        <Step n={4} title="Quand ?">
          <fieldset aria-describedby={describedBy("frequency")} className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <legend className="mb-2 font-semibold">Fréquence</legend>
            {(
              [
                ["once", "Une seule fois"],
                ["daily", "Tous les jours"],
                ["weekdays", "Certains jours"],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className={choiceClass}>
                <input
                  type="radio"
                  name="frequency"
                  value={value}
                  checked={values.frequency === value}
                  onChange={() => set("frequency", value)}
                  className="size-5 accent-prune-noir"
                />
                {label}
              </label>
            ))}
          </fieldset>
          <FieldError id="champ-frequency" message={errors.frequency} />

          {values.frequency === "weekdays" && (
            <>
              <fieldset aria-describedby={describedBy("weekdays")} className="flex flex-wrap gap-2">
                <legend className="mb-2 font-semibold">Jours</legend>
                {WEEKDAYS.map((d) => (
                  <label
                    key={d.n}
                    className="flex size-11 cursor-pointer items-center justify-center rounded-full border border-prune/30 bg-white font-bold has-[:checked]:bg-prune-noir has-[:checked]:text-creme has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-rose"
                  >
                    <input
                      type="checkbox"
                      name="weekdays"
                      value={d.n}
                      checked={values.weekdays.includes(d.n)}
                      onChange={(e) =>
                        set(
                          "weekdays",
                          e.target.checked ? [...values.weekdays, d.n].sort((a, b) => a - b) : values.weekdays.filter((x) => x !== d.n),
                        )
                      }
                      className="sr-only"
                    />
                    <span aria-hidden="true">{d.short}</span>
                    <span className="sr-only">{d.long}</span>
                  </label>
                ))}
              </fieldset>
              <FieldError id="champ-weekdays" message={errors.weekdays} />
            </>
          )}

          <label className={`${choiceClass} self-start`}>
            <input
              type="checkbox"
              name="allDay"
              value="1"
              checked={values.allDay}
              onChange={(e) => set("allDay", e.target.checked)}
              className="size-5 accent-prune-noir"
            />
            Toute la journée
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="campagne-date-debut" className="font-semibold">
                {once ? "Jour de début" : "À partir du"}
              </label>
              <input
                id="campagne-date-debut"
                type="date"
                name="startDate"
                value={values.startDate}
                onChange={(e) => set("startDate", e.target.value)}
                aria-invalid={invalid("startDate")}
                aria-describedby={describedBy("startDate")}
                className={inputClass}
              />
              <FieldError id="champ-startDate" message={errors.startDate} />
            </div>
            {!values.allDay && (
              <div className="flex flex-col gap-1">
                <label htmlFor="campagne-heure-debut" className="font-semibold">
                  {once ? "Heure de début" : "De (heure)"}
                </label>
                <input
                  id="campagne-heure-debut"
                  type="time"
                  name="startTime"
                  value={values.startTime}
                  onChange={(e) => set("startTime", e.target.value)}
                  aria-invalid={invalid("startTime")}
                  aria-describedby={describedBy("startTime")}
                  className={inputClass}
                />
                <FieldError id="champ-startTime" message={errors.startTime} />
              </div>
            )}
            <div className="flex flex-col gap-1">
              <label htmlFor="campagne-date-fin" className="font-semibold">
                {once ? "Jour de fin (vide : le même jour)" : "Jusqu'au"}
              </label>
              <input
                id="campagne-date-fin"
                type="date"
                value={endDate}
                disabled={!once && noEndDate}
                onChange={(e) => set("endDate", e.target.value)}
                aria-invalid={invalid("endDate")}
                aria-describedby={describedBy("endDate")}
                className={`${inputClass} disabled:opacity-50`}
              />
              {!once && (
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={noEndDate}
                    onChange={(e) => {
                      setNoEndDate(e.target.checked);
                      setWeekOffset(0);
                    }}
                    className="size-5 accent-prune-noir"
                  />
                  Sans date de fin
                </label>
              )}
              <FieldError id="champ-endDate" message={fieldError("endDate")} />
            </div>
            {!values.allDay && (
              <div className="flex flex-col gap-1">
                <label htmlFor="campagne-heure-fin" className="font-semibold">
                  {once ? "Heure de fin" : "À (heure)"}
                </label>
                <input
                  id="campagne-heure-fin"
                  type="time"
                  name={untilMidnight ? undefined : "endTime"}
                  value={untilMidnight ? "" : values.endTime}
                  disabled={untilMidnight}
                  onChange={(e) => set("endTime", e.target.value)}
                  aria-invalid={invalid("endTime")}
                  aria-describedby={describedBy("endTime")}
                  className={`${inputClass} disabled:opacity-50`}
                />
                {/* « Jusqu'à minuit » (réponse de Mehdi, T09e) : enregistre 24:00, qu'un champ d'heure ne sait pas afficher. */}
                {untilMidnight && <input type="hidden" name="endTime" value={MIDNIGHT} />}
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={untilMidnight}
                    onChange={(e) => {
                      if (e.target.checked) {
                        endTimeBeforeMidnight.current = values.endTime;
                        set("endTime", MIDNIGHT);
                      } else set("endTime", endTimeBeforeMidnight.current);
                    }}
                    className="size-5 accent-prune-noir"
                  />
                  Jusqu&apos;à minuit
                </label>
                <FieldError id="champ-endTime" message={errors.endTime} />
              </div>
            )}
          </div>
          <FieldError id="champ-quand" message={whenError} />
        </Step>

        <Step n={5} title="Comment ?">
          <fieldset aria-describedby={describedBy("mode")} className="flex flex-col gap-2">
            <legend className="sr-only">Comment la campagne passe</legend>
            {(
              [
                ["replace", "Remplacer le contenu habituel", "Pendant le créneau, seule la campagne passe."],
                ["rotation", "Ajouter à la rotation", "La campagne passe avec le reste du contenu de l'écran."],
              ] as const
            ).map(([value, label, hint]) => (
              <label key={value} className={choiceClass}>
                <input
                  type="radio"
                  name="mode"
                  value={value}
                  checked={values.mode === value}
                  onChange={() => set("mode", value)}
                  className="size-5 accent-prune-noir"
                />
                <span>
                  <span className="block font-semibold">{label}</span>
                  <span className="block text-sm text-[#5E4F59]">{hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <FieldError id="champ-mode" message={errors.mode} />
        </Step>

        <div className="flex flex-wrap gap-3">
          <button type="submit" disabled={pending} className={primaryButton}>
            {pending ? "Enregistrement…" : campaignId ? "Enregistrer la campagne" : "Créer la campagne"}
          </button>
          <Link href="/campagnes" className={secondaryButton}>
            Annuler
          </Link>
        </div>
      </div>

      <aside aria-labelledby="titre-en-clair" className="flex flex-col gap-2 rounded-2xl bg-creme p-4 text-prune lg:sticky lg:top-4">
        <h2 id="titre-en-clair" className="text-lg font-bold">
          En clair
        </h2>
        <p data-testid="en-clair" aria-live="polite" className={sentence ? "" : "text-prune/70"}>
          {sentence ?? "Remplissez le formulaire : le résumé de votre campagne s'affichera ici."}
        </p>
        {screensSummary && (
          <p data-testid="en-clair-ecrans" className="break-words">
            <span className="font-semibold">Écrans :</span> {screensSummary}
          </p>
        )}
        <WeekPreviewPanel
          preview={preview}
          emptyMessage={previewEmpty}
          offset={weekOffset}
          onMove={(delta) => setWeekOffset((o) => o + delta)}
        />
      </aside>
    </form>
  );
}
