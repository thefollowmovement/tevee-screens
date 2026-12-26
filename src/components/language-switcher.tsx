// Choix de la langue FR / EN (T16a) : un formulaire, deux vrais boutons
// (≥ 44 px), la langue en cours marquée par `aria-pressed` et une couleur
// pleine. Fonctionne sans JavaScript (action serveur). Le nom de chaque
// langue est écrit dans cette langue (« Français », « English ») avec son
// attribut `lang`, pour être bien prononcé par un lecteur d'écran.
import { LOCALE_NAMES, LOCALES, translate, type Locale } from "@/i18n";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";

export function LanguageSwitcher({
  locale,
  action,
  hidden = {},
  hideLegend = false,
}: {
  /** Langue affichée en ce moment. */
  locale: Locale;
  /** Action serveur qui reçoit le champ `langue`. */
  action: (formData: FormData) => Promise<void>;
  /** Champs cachés en plus. */
  hidden?: Record<string, string>;
  /** Légende lue par les lecteurs d'écran seulement (un titre visible est déjà là). */
  hideLegend?: boolean;
}) {
  return (
    <form action={action} data-testid="choix-langue">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className={hideLegend ? "sr-only" : "mb-2 text-sm font-semibold text-prune"}>
          {translate(locale, "language.legend")}
        </legend>
        {LOCALES.map((value) => {
          const active = value === locale;
          return (
            <button
              key={value}
              type="submit"
              name="langue"
              value={value}
              lang={value}
              aria-pressed={active}
              className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border-2 px-4 font-semibold ${focus} ${
                active
                  ? "border-prune-noir bg-prune-noir text-creme"
                  : "border-prune/30 bg-white text-prune-noir hover:bg-creme"
              }`}
            >
              {LOCALE_NAMES[value]}
            </button>
          );
        })}
      </fieldset>
    </form>
  );
}
