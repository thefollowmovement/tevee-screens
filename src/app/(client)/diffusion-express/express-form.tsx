"use client";
// Formulaire « Diffusion express » (T10b2a) : trois étapes sur une seule page
// (visuel, écrans, durée), le récapitulatif et « Diffuser maintenant ».
//
// Tous les champs sont contrôlés et l'envoi passe par `onSubmit` (sans remise
// à zéro du formulaire) : après un refus, la saisie reste. Le récapitulatif est
// calculé dans le navigateur avec les mêmes fonctions pures que le serveur ;
// la fin réelle est recalculée par le serveur à l'envoi (son horloge).
import Link from "next/link";
import { startTransition, useActionState, useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { checkedRestaurantCount, ScreenPicker, type PickerScreen } from "@/components/screen-picker";
import { DEFAULT_LOCALE, translator, type Locale, type Translator } from "@/i18n";
import type { ExpressEndMode } from "@/server/express/end-input";
import {
  CLOSING_END,
  closingPlan,
  closingRecap,
  closingRefusal,
  closingTimeLabel,
  openAllDayLabel,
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
  state: "online" | "downloading" | "offline" | "missing" | "unknown";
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
  restaurants: { id: string; name: string; closingTime?: string | null; openAllDay?: boolean }[];
  multiRestaurant: boolean;
  replacements: { mediaName: string; screenIds: string[] }[];
  defaults: { heureFin: string; dateFin: string; dateMin: string; dateMax: string };
  /** Heure du serveur au rendu (ISO) : point de départ du récapitulatif, mis à jour ensuite. */
  nowIso: string;
  /** Langue de la personne connectée (T16b3) ; français par défaut. */
  locale?: Locale;
}

/** Durée du choix « 1 heure ». */
export const DEFAULT_DURATION_MINUTES = 60;

const END_CHOICES = [
  { value: "duree", label: "express.end.oneHour" },
  { value: "heure", label: "express.end.untilTime" },
  { value: "date", label: "express.end.custom" },
] as const satisfies readonly { value: ExpressEndMode; label: string }[];

const STATE_STYLE: Record<ExpressFormScreen["state"], string> = {
  online: "bg-[#E2F3E6] text-[#17613A]",
  downloading: "bg-[#E2F3E6] text-[#17613A]",
  offline: "bg-[#EFE6EA] text-[#5E4F59]",
  missing: "bg-[#FDE7E4] text-[#A11A10]",
  unknown: "bg-[#EFE6EA] text-[#5E4F59]",
};

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} data-testid={`erreur-${id}`} className="text-sm font-semibold wrap-anywhere text-[#A11A10]">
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
 * Option « Jusqu'à la fermeture » (T10b2b). Un seul restaurant : « (23:30) ».
 * Plusieurs restaurants : active si au moins un restaurant coché ferme plus
 * tard. Grisée : la raison est toujours écrite dessous (T51), avec le lien vers
 * les réglages s'il manque une heure de fermeture. Exception (T61 : aucun écran
 * relié ; T123 : aucun écran prêt après un envoi refusé) : `reasonShownIn`, la
 * raison est déjà écrite plus haut dans le formulaire.
 */
function ClosingChoice(props: {
  checked: boolean;
  onChange: () => void;
  /** Pourquoi l'option est grisée ; `null` : proposée. */
  reason: string | null;
  /** Identifiant du texte de la page qui donne déjà cette raison : l'option y renvoie, sans la répéter. */
  reasonShownIn?: string;
  /** Heure de fermeture à indiquer : lien vers les réglages. */
  settingsLink: boolean;
  /** Un seul restaurant : heure affichée dans l'option. */
  endsAt: Date | undefined;
  locale: Locale;
  t: Translator;
}) {
  const { checked, onChange, reason, reasonShownIn, settingsLink, endsAt, locale, t } = props;
  const reasonId = useId();
  const available = reason === null;
  const label = endsAt
    ? t("express.untilClosingAt", { time: closingTimeLabel(endsAt, locale) })
    : t("express.untilClosing");
  return (
    <div className="flex flex-col gap-1">
      <label className={`${choiceClass} ${available ? "" : "opacity-60"}`}>
        <input
          type="radio"
          name="fin"
          value={CLOSING_END}
          checked={checked && available}
          disabled={!available}
          aria-describedby={available ? undefined : (reasonShownIn ?? reasonId)}
          onChange={onChange}
          className="size-5 shrink-0 accent-prune-noir"
        />
        <span className="font-semibold">{label}</span>
      </label>
      {!available && !reasonShownIn && (
        <p id={reasonId} data-testid="raison-fermeture" className="text-sm wrap-anywhere text-[#5E4F59]">
          {reason}
        </p>
      )}
      {!available && settingsLink && (
        <Link href="/reglages" className={`${linkClass} self-start`}>
          {t("express.setClosingTime")}
        </Link>
      )}
    </div>
  );
}

export function ExpressForm(props: ExpressFormProps) {
  const { espaceClientId, media, screens, restaurants, multiRestaurant, replacements, defaults } = props;
  const locale = props.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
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
  // Choix des écrans par restaurant : composant partagé avec les campagnes (T15b1).
  const pickerScreens: PickerScreen[] = screens.map((s) => ({
    id: s.id,
    name: s.name,
    restaurantId: s.restaurantId,
    disabled: !s.ready,
    note: s.ready ? null : s.notReadyReason,
    badge: { label: s.stateLabel, className: STATE_STYLE[s.state] },
  }));
  // Rien à cocher (T58b) : dire pourquoi, jamais « cochez » ou « choisissez un écran ».
  const nothingToCheck =
    ready.length > 0 ? null : t(screens.length === 0 ? "express.noScreens" : "express.noScreenReady");
  // Aide « hors ligne » (T59) : seulement si un écran prêt est hors ligne. Cochés
  // ensuite par la personne : le texte est caché, sa place reste (la liste ne bouge pas sous le doigt).
  // Texte « pas cochés d'office » (T123) : vrai aussi quand la personne en a coché une partie.
  const offlineReady = ready.filter((s) => s.state === "offline");
  const offlineUnchecked = offlineReady.some((s) => !checked.has(s.id));
  const restaurantCount = checkedRestaurantCount(pickerScreens, checked);
  const chosenMedia = media.find((m) => m.id === mediaId);
  // « Jusqu'à la fermeture » (T10b2b) : fin de chaque restaurant coché (un seul restaurant : le sien).
  const single = !multiRestaurant;
  const closingRestaurants = single
    ? restaurants.slice(0, 1)
    : restaurants.filter((r) => ready.some((s) => checked.has(s.id) && s.restaurantId === r.id));
  const closing = closingPlan(
    closingRestaurants.map((r) => ({
      id: r.id,
      name: r.name,
      closingTime: r.closingTime ?? null,
      openAllDay: r.openAllDay === true,
    })),
    now,
  );
  const closingWarning = closingRefusal(closing, single, locale);
  const closingAvailable = closing.ends.length > 0;
  // Option grisée : toujours une raison (T51). Le choix de la personne n'est jamais changé à sa place (T15d).
  function closingReason(): string | null {
    if (closingAvailable) return null;
    if (closingWarning === null) return nothingToCheck ?? t("express.closingNeedsScreen");
    if (single && closing.allDay.length > 0) return openAllDayLabel(locale);
    if (single && closing.closed.length > 0) return t("express.alreadyClosed");
    return closingWarning;
  }
  const reason = closingReason();
  // Raison de l'option grisée déjà écrite sous « Écrans » (T61, T123) : aucun écran relié
  // (toujours), ou écrans reliés mais aucun prêt après un envoi refusé (erreur du champ).
  const reasonAlreadyShown =
    nothingToCheck !== null && reason === nothingToCheck && (screens.length === 0 || Boolean(errors.screenIds));
  const endText =
    fin === CLOSING_END
      ? closingRecap(closing, now, single, locale)
      : endSummary({ fin, dureeMinutes: String(DEFAULT_DURATION_MINUTES), heureFin, dateFin }, now, locale);
  const replaced = replacementParts(replacements, checked, screenName, locale);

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

  return (
    <form onSubmit={onSubmit} noValidate className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <div className="flex min-w-0 flex-col gap-6">
        <Step n={1} title={t("express.step.media")}>
          {media.length === 0 ? (
            <div data-testid="visuels-vide" className="flex flex-col items-start gap-2 rounded-lg bg-creme p-4 text-prune">
              <p>{t("express.noMedia")}</p>
              <Link href="/mediatheque" className={linkClass}>
                {t("express.importMedia")}
              </Link>
            </div>
          ) : (
            <>
              <fieldset aria-describedby={describedBy("mediaId")} aria-invalid={invalid("mediaId")} className="min-w-0">
                <legend className="sr-only">{t("express.mediaLegend")}</legend>
                <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
                          <img src={m.thumbnailUrl} alt="" loading="lazy" className="h-11 w-20 shrink-0 rounded bg-prune-noir object-cover" />
                        ) : (
                          <span aria-hidden="true" className="flex h-11 w-20 shrink-0 items-center justify-center rounded bg-[#EFE6EA] text-xs text-[#6E5F69]">
                            {m.type === "video" ? t("express.video") : t("express.image")}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 font-semibold wrap-anywhere">
                          {m.name}
                          {m.type === "video" && <span className="block text-sm font-normal text-[#5E4F59]">{t("express.video")}</span>}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
              <Link href="/mediatheque" className={`${linkClass} self-start text-sm`}>
                {t("express.importOther")}
              </Link>
            </>
          )}
          <FieldError id="champ-mediaId" message={errors.mediaId} />
        </Step>

        <Step n={2} title={t("express.step.screens")}>
          {screens.length === 0 ? (
            // Après un envoi refusé, ce même texte devient l'erreur du champ (T61 : jamais deux fois).
            <p
              id="champ-screenIds"
              data-testid={errors.screenIds ? "erreur-champ-screenIds" : "ecrans-vide"}
              className={`rounded-lg bg-creme p-4 ${errors.screenIds ? "font-semibold text-[#A11A10]" : "text-prune"}`}
            >
              {t("express.noScreens")}
            </p>
          ) : (
            <fieldset aria-describedby={describedBy("screenIds")} aria-invalid={invalid("screenIds")} className="flex min-w-0 flex-col gap-3">
              <legend className="sr-only">{t("express.screensLegend")}</legend>
              {offlineReady.length > 0 && (
                <p className={`text-sm text-[#5E4F59] ${offlineUnchecked ? "" : "invisible"}`}>{t("express.offlineHelp")}</p>
              )}
              <ScreenPicker
                screens={pickerScreens}
                restaurants={restaurants}
                multiRestaurant={multiRestaurant}
                selected={checked}
                onToggle={toggle}
                describedBy={describedBy("screenIds")}
                locale={locale}
              />
            </fieldset>
          )}
          {screens.length > 0 && (
            <FieldError id="champ-screenIds" message={errors.screenIds && (nothingToCheck ?? errors.screenIds)} />
          )}
        </Step>

        <Step n={3} title={t("express.step.end")}>
          <fieldset aria-describedby={describedBy("fin")} className="flex min-w-0 flex-col gap-2">
            <legend className="sr-only">{t("express.endLegend")}</legend>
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
                <span className="font-semibold">{t(c.label)}</span>
              </label>
            ))}
            <ClosingChoice
              checked={fin === CLOSING_END}
              onChange={() => setFin(CLOSING_END)}
              reason={reason}
              reasonShownIn={reasonAlreadyShown ? "champ-screenIds" : undefined}
              settingsLink={closing.notSet.length > 0}
              endsAt={single ? closing.ends[0]?.endsAt : undefined}
              locale={locale}
              t={t}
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
                {t("express.endTime")}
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
              <p className="text-sm text-[#5E4F59]">{t("express.endTimeHelp")}</p>
              <FieldError id="champ-heureFin" message={errors.heureFin} />
            </div>
          )}
          {fin === "date" && (
            <div className="flex flex-col gap-1">
              <label htmlFor="express-date-fin" className="font-semibold">
                {t("express.endDate")}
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
              <p className="text-sm text-[#5E4F59]">{t("express.endDateHelp")}</p>
              <FieldError id="champ-dateFin" message={errors.dateFin} />
            </div>
          )}
        </Step>
      </div>

      <aside aria-labelledby="titre-recap" className="flex flex-col gap-3 rounded-2xl bg-creme p-4 text-prune lg:sticky lg:top-4">
        <h2 id="titre-recap" className="text-lg font-bold text-prune-noir">
          {t("express.recap")}
        </h2>
        <dl data-testid="recapitulatif" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="font-semibold">{t("express.recap.media")}</dt>
          <dd data-testid="recap-visuel" className="wrap-anywhere">
            {chosenMedia ? chosenMedia.name : t("express.recap.toChoose")}
          </dd>
          <dt className="font-semibold">{t("express.screens")}</dt>
          <dd data-testid="recap-ecrans">{screensCountLabel(checked.size, restaurantCount, multiRestaurant, locale)}</dd>
          <dt className="font-semibold">{t("express.start")}</dt>
          <dd>{t("express.recap.now")}</dd>
          <dt className="font-semibold">{t("express.end")}</dt>
          <dd data-testid="recap-fin">{endText ?? t("express.recap.toSpecify")}</dd>
        </dl>
        {fin === CLOSING_END && !single && closingWarning && (
          <p data-testid="recap-fermeture" className="rounded-lg bg-white/70 px-3 py-2 font-semibold wrap-anywhere text-[#A11A10]">
            {closingWarning}
          </p>
        )}
        {replaced.length > 0 && (
          <p data-testid="recap-remplacement" className="rounded-lg bg-white/70 px-3 py-2 font-semibold wrap-anywhere text-prune-noir">
            {t("express.recap.replaces", { list: replaced.join(locale === "en" ? "; " : "\u00a0; ") })}
          </p>
        )}
        <p>{t("express.recap.afterwards")}</p>
        <button type="submit" disabled={pending} className={`${primaryButton} w-full text-lg`}>
          {pending ? t("express.submitting") : t("express.submit")}
        </button>
        {state.status !== "idle" && state.message && (
          <p
            role={state.status === "error" ? "alert" : "status"}
            data-testid={state.status === "error" ? "erreur-formulaire" : "diffusion-demandee"}
            className={`rounded-lg px-3 py-2 font-semibold wrap-anywhere ${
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
