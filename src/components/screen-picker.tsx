"use client";
// Choix des écrans par restaurant (T15b1), partagé par la diffusion express
// (T10b2a) et le formulaire des campagnes.
//
// Client à au moins deux restaurants : « Tous les restaurants », puis par
// restaurant une case « Tout le restaurant » (état partiel : `indeterminate` +
// « 2 sur 3 ») et ses écrans ; seuls les restaurants qui ont des écrans sont
// listés ; les écrans sans restaurant visible sont regroupés à part. Un seul
// restaurant : « Tous les écrans » et la liste, jamais le mot « restaurant ».
//
// Le composant n'a pas d'état : la page garde la sélection et la reçoit par
// `onToggle`. Ce qui diffère entre les pages passe par chaque écran : grisé
// (`disabled`), ligne d'explication (`note`), pastille d'état (`badge`).
// Textes dans la langue `locale` (T16b2, français par défaut) ; les noms
// d'écrans et de restaurants ne sont jamais traduits.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { DEFAULT_LOCALE, interpolate, translate, translatePlural, translator, type Locale } from "@/i18n";
import { formatNumber } from "@/i18n/format";

export interface PickerScreen {
  id: string;
  name: string;
  restaurantId: string | null;
  /** Grisé et jamais coché (ex. écran pas encore prêt pour une diffusion express). */
  disabled?: boolean;
  /** Ligne sous le nom, reliée à la case (ex. raison « pas encore prêt »). */
  note?: string | null;
  /** Pastille à droite du nom (ex. « En ligne »). */
  badge?: { label: string; className: string } | null;
}

export interface PickerRestaurant {
  id: string;
  name: string;
}

const choiceClass =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-prune/20 bg-fond px-3 py-2 has-[:checked]:border-prune-noir has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-rose has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";

/** Écrans cochables (non grisés). */
const selectable = (screens: readonly PickerScreen[]) => screens.filter((s) => !s.disabled);

/** Identifiants des écrans cochés et cochables. */
export function checkedIds(screens: readonly PickerScreen[], selected: ReadonlySet<string>): Set<string> {
  return new Set(selectable(screens).filter((s) => selected.has(s.id)).map((s) => s.id));
}

/** Nombre de restaurants distincts parmi les écrans cochés. */
export function checkedRestaurantCount(screens: readonly PickerScreen[], selected: ReadonlySet<string>): number {
  const checked = checkedIds(screens, selected);
  return new Set(screens.filter((s) => checked.has(s.id) && s.restaurantId !== null).map((s) => s.restaurantId)).size;
}

/** Restaurants qui ont des écrans (dans l'ordre reçu) et écrans sans restaurant visible. */
export function groupByRestaurant(screens: readonly PickerScreen[], restaurants: readonly PickerRestaurant[]) {
  const groups = restaurants
    .map((r) => ({ id: r.id, name: r.name, screens: screens.filter((s) => s.restaurantId === r.id) }))
    .filter((g) => g.screens.length > 0);
  const known = new Set(groups.map((g) => g.id));
  const orphans = screens.filter((s) => s.restaurantId === null || !known.has(s.restaurantId));
  return { groups, orphans };
}

/** Noms des restaurants dont tous les écrans cochables sont cochés (au moins un). */
export function fullyCheckedRestaurants(
  screens: readonly PickerScreen[],
  restaurants: readonly PickerRestaurant[],
  selected: ReadonlySet<string>,
): string[] {
  return groupByRestaurant(screens, restaurants)
    .groups.filter((g) => {
      const ids = selectable(g.screens).map((s) => s.id);
      return ids.length > 0 && ids.every((id) => selected.has(id));
    })
    .map((g) => g.name);
}

/**
 * « dans 2 restaurants » / « in 2 restaurants ». Écrit dans le code pour chaque
 * langue (pas dans le dictionnaire : le morceau « restaurant », identique en
 * anglais, y serait pris pour un reste de français). Pluriel : 0 et 1 au
 * singulier en français, seulement 1 en anglais (comme `translatePlural`).
 */
function inRestaurantsText(restaurants: number, locale: Locale): string {
  const count = formatNumber(locale === "en" ? "en" : "fr", restaurants);
  if (locale === "en") return `in ${count} ${restaurants === 1 ? "restaurant" : "restaurants"}`;
  return `dans ${count} ${restaurants <= 1 ? "restaurant" : "restaurants"}`;
}

/** « 3 écrans », « 3 écrans dans 2 restaurants » (client à plusieurs restaurants) ; « 3 screens in 2 restaurants ». */
export function screensCountText(
  screens: number,
  restaurants: number,
  multiRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const base = translatePlural(locale, "count.screens", screens);
  if (!multiRestaurant || screens <= 0) return base;
  return `${base} ${inRestaurantsText(restaurants, locale)}`;
}

/** Compteur sous les cases : « 2 écrans dans 1 restaurant sélectionnés », « 1 screen selected ». */
export function selectedScreensText(
  screens: number,
  restaurants: number,
  multiRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string {
  if (!multiRestaurant || screens <= 0) return translatePlural(locale, "picker.selected", screens);
  return interpolate(translatePlural(locale, "picker.selectedIn", screens), {
    inRestaurants: inRestaurantsText(restaurants, locale),
  });
}

/** Case « tout cocher » d'un groupe, avec l'état partiel visible (`indeterminate`). */
function GroupCheckbox({
  ids,
  checked,
  onToggle,
  testId,
  locale,
  children,
}: {
  ids: readonly string[];
  checked: ReadonlySet<string>;
  onToggle: (ids: readonly string[], on: boolean) => void;
  testId: string;
  locale: Locale;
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
        {translate(locale, "picker.partial", { count, total: ids.length })}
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
  screen: PickerScreen;
  checked: boolean;
  onToggle: (ids: readonly string[], on: boolean) => void;
  describedBy: string | undefined;
}) {
  const noteId = useId();
  const note = screen.note ?? null;
  return (
    <li>
      <label className={choiceClass} data-testid="ecran-choix" data-ecran={screen.name}>
        <input
          type="checkbox"
          name="screenIds"
          value={screen.id}
          checked={!screen.disabled && checked}
          disabled={screen.disabled === true}
          onChange={(e) => onToggle([screen.id], e.target.checked)}
          aria-describedby={[note === null ? null : noteId, describedBy ?? null].filter((x) => x !== null).join(" ") || undefined}
          className="size-5 shrink-0 accent-prune-noir"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-semibold break-words">{screen.name}</span>
          {note !== null && (
            <span id={noteId} className="text-sm text-[#7A4300]">
              {note}
            </span>
          )}
        </span>
        {screen.badge && (
          <span data-testid="etat-ecran" className={`shrink-0 rounded-full px-3 py-0.5 text-[13px] font-semibold ${screen.badge.className}`}>
            {screen.badge.label}
          </span>
        )}
      </label>
    </li>
  );
}

/**
 * Les cases des écrans (vrais `<input type="checkbox" name="screenIds">`), les
 * cases de groupe et le compteur « N écrans dans M restaurants sélectionnés ».
 * À placer dans le `<fieldset>` de la page (légende et message d'erreur restent à la page).
 */
export function ScreenPicker({
  screens,
  restaurants,
  multiRestaurant,
  selected,
  onToggle,
  describedBy,
  locale = DEFAULT_LOCALE,
}: {
  screens: readonly PickerScreen[];
  /** Restaurants du client, dans l'ordre d'affichage (ceux sans écran ne sont pas affichés). */
  restaurants: readonly PickerRestaurant[];
  /** Le client a au moins deux restaurants : niveau « restaurant » affiché. */
  multiRestaurant: boolean;
  selected: ReadonlySet<string>;
  onToggle: (ids: readonly string[], on: boolean) => void;
  /** Identifiant du message d'erreur du champ, relié à chaque case d'écran. */
  describedBy?: string;
  /** Langue de la personne connectée (T16b2) ; français par défaut. */
  locale?: Locale;
}) {
  const t = translator(locale);
  const checked = checkedIds(screens, selected);
  const restaurantCount = checkedRestaurantCount(screens, selected);
  const ids = (list: readonly PickerScreen[]) => selectable(list).map((s) => s.id);
  const { groups, orphans } = groupByRestaurant(screens, restaurants);
  const option = (s: PickerScreen) => (
    <ScreenOption key={s.id} screen={s} checked={checked.has(s.id)} onToggle={onToggle} describedBy={describedBy} />
  );

  return (
    <>
      {multiRestaurant ? (
        <>
          <GroupCheckbox ids={ids(screens)} checked={checked} onToggle={onToggle} testId="tous-restaurants" locale={locale}>
            {t("picker.allRestaurants")}
          </GroupCheckbox>
          {groups.map((g) => (
            <div key={g.id} data-testid="restaurant" data-restaurant={g.name} className="flex flex-col gap-2 rounded-xl border border-prune/15 p-2">
              <GroupCheckbox ids={ids(g.screens)} checked={checked} onToggle={onToggle} testId="tout-le-restaurant" locale={locale}>
                {g.name}{" "}
                <span className="block text-sm font-normal text-[#5E4F59]">{t("picker.wholeRestaurant")}</span>
              </GroupCheckbox>
              <ul aria-label={t("picker.restaurantScreens", { name: g.name })} className="flex flex-col gap-2 pl-4">
                {g.screens.map(option)}
              </ul>
            </div>
          ))}
          {orphans.length > 0 && (
            <ul aria-label={t("picker.otherScreens")} className="flex flex-col gap-2">
              {orphans.map(option)}
            </ul>
          )}
        </>
      ) : (
        <>
          <GroupCheckbox ids={ids(screens)} checked={checked} onToggle={onToggle} testId="tous-ecrans" locale={locale}>
            {t("picker.allScreens")}
          </GroupCheckbox>
          <ul aria-label={t("picker.screens")} className="flex flex-col gap-2 pl-4">
            {screens.map(option)}
          </ul>
        </>
      )}
      <p data-testid="compteur-ecrans" aria-live="polite" className="font-semibold text-prune-noir">
        {selectedScreensText(checked.size, restaurantCount, multiRestaurant, locale)}
      </p>
    </>
  );
}
