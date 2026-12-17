"use client";
// Parties interactives de la page « Modifier un écran » (T08b) : liste
// réordonnable (boutons Monter / Descendre au clavier, glisser-déposer à la
// souris en plus), durée et période d'un élément, mini médiathèque, barre
// « Annuler / Publier ». Toutes les écritures passent par les actions
// serveur de ./actions (jamais d'appel direct au serveur des écrans).
import { useActionState, useEffect, useOptimistic, useRef, useState, useTransition, type DragEvent } from "react";
import { ajouterMedia, annulerModifications, modifierElement, publierEcran, reordonnerElements, retirerElement } from "./actions";
import { acceptFirstClickOnly, EDITOR_IDLE, translate, translatePlural, translator, type EditorActionState, type Locale } from "./editor-state";

export interface EditorItem {
  id: string;
  name: string;
  type: "image" | "video";
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  /** « 15 s », « Automatique (10 s) », « Automatique (vidéo en entier) ». */
  durationLabel: string;
  /** « Tout le temps », « Du … au … » (heure de Paris). */
  periodLabel: string;
  /** Valeurs des champs « date et heure » (heure de Paris), vides si pas de limite. */
  fromValue: string;
  toValue: string;
  /** Média pas prêt ou en cours de suppression : la publication sera refusée. */
  notReadyNote: string | null;
  /** La fin de sa période est déjà passée : il ne passera plus (avertissement, sans blocage). */
  periodEnded?: boolean;
  /**
   * Dernière écriture des réglages de l'élément (durée, période) côté serveur :
   * change aussi quand « Annuler » les remet à l'identique, mais PAS quand
   * l'élément est seulement déplacé ou qu'une publication se termine.
   */
  revision?: string;
}

export interface MiniMedia {
  id: string;
  name: string;
  type: "image" | "video";
  thumbnailUrl: string | null;
  ready: boolean;
  /** État lisible quand le média n'est pas prêt. */
  stateLabel: string;
}

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose";
const SMALL_BUTTON = `inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg border border-prune/25 bg-white px-3 text-sm font-semibold text-prune-noir hover:bg-fond disabled:cursor-not-allowed disabled:opacity-40 ${FOCUS}`;
const INPUT = "min-h-11 w-full rounded-lg border border-prune/25 bg-white px-3 text-base focus:border-prune focus:outline-2 focus:outline-offset-1 focus:outline-rose";
const ERROR_TEXT = "font-semibold text-[#A11A10]";

function Thumb({ url, type, className = "" }: { url: string | null; type: "image" | "video"; className?: string }) {
  return (
    <div className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-prune text-creme ${className}`}>
      {url ? (
        // Fichier servi par notre route protégée (session + garde) : pas d'optimisation d'image.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          {type === "video" ? <path d="M8 5v14l11-7z" fill="currentColor" /> : <rect x="3" y="4" width="18" height="16" rx="2" />}
        </svg>
      )}
    </div>
  );
}

function formData(values: Record<string, string>, list?: { name: string; values: readonly string[] }): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  if (list) for (const v of list.values) fd.append(list.name, v);
  return fd;
}

/**
 * Liste ordonnée de ce qui passe sur l'écran. Ses boutons changent ce qui se
 * trouve sous le doigt : seul le premier clic d'un double clic compte (T57).
 */
export function ItemsList({
  screenId,
  espaceClientId,
  items,
  locale = "fr",
}: {
  screenId: string;
  espaceClientId: string;
  items: EditorItem[];
  /** Langue de la personne connectée (T16b1). */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [shown, setShown] = useOptimistic(items, (_current, next: EditorItem[]) => next);
  const [, startTransition] = useTransition();
  const [notice, setNotice] = useState<EditorActionState>(EDITOR_IDLE);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const heading = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef<string | null>(null);
  const dragged = useRef<string | null>(null);

  // Après un déplacement, le focus reste sur le bouton de l'élément déplacé
  // (l'autre bouton s'il est arrivé en haut ou en bas de la liste).
  useEffect(() => {
    const key = focusNext.current;
    if (!key) return;
    focusNext.current = null;
    if (key === "titre") heading.current?.focus();
    else buttons.current.get(key)?.focus();
  }, [shown]);

  function sendOrder(next: EditorItem[], moved: EditorItem) {
    const position = next.findIndex((i) => i.id === moved.id);
    startTransition(async () => {
      setShown(next);
      const result = await reordonnerElements(
        EDITOR_IDLE,
        formData({ screenId, espaceClientId }, { name: "itemIds", values: next.map((i) => i.id) }),
      );
      setNotice(result.status === "error" ? result : { status: "ok", message: t("editor.moved", { name: moved.name, position: position + 1, total: next.length }) });
    });
  }

  function move(index: number, delta: -1 | 1) {
    const next = [...shown];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    const target = index + delta;
    next.splice(target, 0, moved);
    const direction = target === 0 ? "bas" : target === next.length - 1 ? "haut" : delta < 0 ? "haut" : "bas";
    focusNext.current = `${moved.id}:${direction}`;
    sendOrder(next, moved);
  }

  function remove(item: EditorItem) {
    focusNext.current = "titre";
    startTransition(async () => {
      setShown(shown.filter((i) => i.id !== item.id));
      setNotice(await retirerElement(EDITOR_IDLE, formData({ itemId: item.id, espaceClientId })));
    });
  }

  function drop(event: DragEvent, targetId: string) {
    event.preventDefault();
    const from = shown.findIndex((i) => i.id === dragged.current);
    const to = shown.findIndex((i) => i.id === targetId);
    dragged.current = null;
    if (from < 0 || to < 0 || from === to) return;
    const next = [...shown];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    sendOrder(next, moved!);
  }

  return (
    <section aria-labelledby="titre-liste" className="flex flex-col gap-4 rounded-2xl border border-[#ECE1E6] bg-white p-4 md:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="titre-liste" ref={heading} tabIndex={-1} className="text-lg font-bold focus:outline-none">
          {t("editor.listTitle")}
        </h2>
        <p className="text-sm text-[#5E4F59]">
          {shown.length === 0 ? t("editor.noItems") : translatePlural(locale, "editor.itemsInOrder", shown.length)}
        </p>
      </div>
      <p role="status" aria-live="polite" className={`text-sm ${notice.status === "error" ? ERROR_TEXT : "text-prune/80"}`}>
        {notice.message}
      </p>
      {shown.length === 0 ? (
        <div className="rounded-xl bg-creme p-5 text-prune">
          <p className="font-semibold">{t("editor.emptyTitle")}</p>
          <p className="mt-1 text-sm text-prune/80">{t("editor.emptyHelp")}</p>
        </div>
      ) : (
        <ol aria-label={t("editor.orderLabel")} className="flex flex-col gap-3">
          {shown.map((item, index) => (
            <li
              key={item.id}
              data-testid="element-ecran"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => drop(e, item.id)}
              className="flex flex-col gap-3 rounded-xl border border-[#ECE1E6] bg-fond p-3"
            >
              <div className="flex min-w-0 items-start gap-3">
                {/* Poignée de glisser-déposer (souris) ; au clavier : boutons Monter / Descendre. */}
                <span
                  aria-hidden="true"
                  draggable
                  onDragStart={(e) => {
                    dragged.current = item.id;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", item.id);
                  }}
                  title={t("editor.dragHandle")}
                  className="flex min-h-11 w-8 shrink-0 cursor-grab flex-col items-center justify-center gap-0.5 rounded-md text-sm font-bold text-prune/70 hover:bg-white"
                >
                  <span>{index + 1}</span>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="9" cy="6" r="1.6" />
                    <circle cx="15" cy="6" r="1.6" />
                    <circle cx="9" cy="12" r="1.6" />
                    <circle cx="15" cy="12" r="1.6" />
                    <circle cx="9" cy="18" r="1.6" />
                    <circle cx="15" cy="18" r="1.6" />
                  </svg>
                </span>
                <Thumb url={item.thumbnailUrl} type={item.type} className="h-14 w-24" />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <h3 className="font-semibold wrap-anywhere">{item.name}</h3>
                  <p className="text-sm text-[#5E4F59]">
                    {item.type === "image" ? t("editor.image") : t("editor.video")} ·{" "}
                    {t("editor.duration", { duration: item.durationLabel })}
                  </p>
                  <p className="text-sm text-[#5E4F59]">{t("editor.period", { period: item.periodLabel })}</p>
                  {item.periodEnded && (
                    <p data-testid="periode-terminee" className="text-sm font-semibold text-[#7A4300]">
                      {t("editor.periodEnded")}
                    </p>
                  )}
                  {item.notReadyNote && <p className={`text-sm ${ERROR_TEXT}`}>{item.notReadyNote}</p>}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  ref={(el) => {
                    if (el) buttons.current.set(`${item.id}:haut`, el);
                    else buttons.current.delete(`${item.id}:haut`);
                  }}
                  disabled={index === 0}
                  onClick={(event) => acceptFirstClickOnly(event) && move(index, -1)}
                  aria-label={t("editor.moveUpLabel", { name: item.name })}
                  className={SMALL_BUTTON}
                >
                  <span aria-hidden="true">↑</span> {t("editor.moveUp")}
                </button>
                <button
                  type="button"
                  ref={(el) => {
                    if (el) buttons.current.set(`${item.id}:bas`, el);
                    else buttons.current.delete(`${item.id}:bas`);
                  }}
                  disabled={index === shown.length - 1}
                  onClick={(event) => acceptFirstClickOnly(event) && move(index, 1)}
                  aria-label={t("editor.moveDownLabel", { name: item.name })}
                  className={SMALL_BUTTON}
                >
                  <span aria-hidden="true">↓</span> {t("editor.moveDown")}
                </button>
                <button
                  type="button"
                  onClick={(event) => acceptFirstClickOnly(event) && remove(item)}
                  aria-label={t("editor.removeLabel", { name: item.name })}
                  className={`${SMALL_BUTTON} sm:ml-auto`}
                >
                  {t("editor.remove")}
                </button>
              </div>
              <details className="rounded-lg bg-white">
                <summary className={`flex min-h-11 cursor-pointer items-center px-3 text-sm font-semibold ${FOCUS}`}>
                  {t("editor.editSettings")}
                </summary>
                <ItemSettingsForm item={item} espaceClientId={espaceClientId} locale={locale} />
              </details>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** État du formulaire de réglages : la saisie refusée est gardée pour être corrigée. */
type SettingsState = EditorActionState & {
  submitted?: { duree: string; debut: string; fin: string };
  /** Version de l'élément (côté serveur) au moment du refus. */
  version?: string;
};

/**
 * Version des réglages visibles de l'élément (durée, période) telle que relue
 * du serveur : change quand ils sont modifiés (y compris remis à l'identique
 * par « Annuler », qui les réécrit), pas quand l'élément est déplacé ni quand
 * une publication se termine (la saisie refusée en cours est alors gardée).
 */
function itemVersion(item: EditorItem): string {
  return [item.revision ?? "", item.durationSeconds ?? "", item.fromValue, item.toValue].join("|");
}

/** Durée (secondes, vide = automatique) et période (heure de Paris) d'un élément. */
export function ItemSettingsForm({
  item,
  espaceClientId,
  locale = "fr",
}: {
  item: EditorItem;
  espaceClientId: string;
  locale?: Locale;
}) {
  const t = translator(locale);
  // Après un refus, React remet le formulaire à ses valeurs par défaut : on
  // garde donc la saisie refusée comme valeurs par défaut, pour que le
  // commerçant la corrige au lieu de tout retaper. Après un succès, les
  // valeurs affichées sont celles enregistrées (page relue).
  const [state, action, pending] = useActionState<SettingsState, FormData>(
    async (previous: SettingsState, fd: FormData): Promise<SettingsState> => {
      const field = (name: string) => {
        const value = fd.get(name);
        return typeof value === "string" ? value : "";
      };
      // Le champ « nombre » du navigateur accepte « 1e3 », « 2.5 »… : seul un
      // nombre entier de secondes est permis (même règle que le serveur).
      const duree = field("duree").trim();
      const result: EditorActionState =
        duree !== "" && !/^\d{1,9}$/.test(duree)
          ? { status: "error", message: t("editor.durationInvalid") }
          : await modifierElement(previous, fd);
      if (result.status !== "error") return result;
      return {
        ...result,
        submitted: { duree: field("duree"), debut: field("debut"), fin: field("fin") },
        version: field("version"),
      };
    },
    EDITOR_IDLE,
  );
  // La saisie refusée n'est gardée que tant que l'élément n'a pas changé côté
  // serveur (ex. « Annuler ») : sinon, les champs reprennent les valeurs
  // enregistrées et l'ancien refus disparaît.
  const version = itemVersion(item);
  const stale = state.version !== undefined && state.version !== version;
  const values =
    state.submitted && !stale
      ? state.submitted
      : {
          duree: item.durationSeconds === null ? "" : String(item.durationSeconds),
          debut: item.fromValue,
          fin: item.toValue,
        };
  // Champs recréés quand leur source change (saisie gardée ↔ valeurs du serveur).
  const fieldsKey = state.submitted && !stale ? `saisie|${version}` : `serveur|${version}`;
  const base = `reglages-${item.id}`;
  return (
    <form action={action} className="flex flex-col gap-3 px-3 pt-1 pb-3">
      <input type="hidden" name="itemId" value={item.id} />
      <input type="hidden" name="espaceClientId" value={espaceClientId} />
      <input type="hidden" name="version" value={version} />
      <div className="flex flex-col gap-1">
        <label htmlFor={`${base}-duree`} className="text-sm font-semibold">
          {t("editor.durationField")}
        </label>
        <input
          key={`duree|${fieldsKey}`}
          id={`${base}-duree`}
          name="duree"
          type="number"
          inputMode="numeric"
          min={1}
          max={86400}
          step={1}
          defaultValue={values.duree}
          placeholder={t("editor.durationPlaceholder")}
          aria-describedby={`${base}-duree-aide`}
          className={`${INPUT} sm:max-w-40`}
        />
        <p id={`${base}-duree-aide`} className="text-sm text-[#5E4F59]">
          {t("editor.durationHelp")}
        </p>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-semibold">{t("editor.periodLegend")}</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label htmlFor={`${base}-debut`} className="text-sm">
              {t("editor.periodFrom")}
            </label>
            <input
              key={`debut|${fieldsKey}`}
              id={`${base}-debut`}
              name="debut"
              type="datetime-local"
              min="2000-01-01T00:00"
              max="2037-12-31T23:59"
              defaultValue={values.debut}
              className={INPUT}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${base}-fin`} className="text-sm">
              {t("editor.periodTo")}
            </label>
            <input
              key={`fin|${fieldsKey}`}
              id={`${base}-fin`}
              name="fin"
              type="datetime-local"
              min="2000-01-01T00:00"
              max="2037-12-31T23:59"
              defaultValue={values.fin}
              className={INPUT}
            />
          </div>
        </div>
        <p className="text-sm text-[#5E4F59]">{t("editor.periodHelp")}</p>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className={`min-h-11 rounded-lg bg-prune-noir px-4 text-sm font-semibold text-creme hover:bg-prune disabled:opacity-70 ${FOCUS}`}
        >
          {pending ? t("editor.saving") : t("editor.save")}
        </button>
        <p role="status" aria-live="polite" className={`text-sm ${state.status === "error" ? ERROR_TEXT : "text-prune/80"}`}>
          {stale ? null : state.message}
        </p>
      </div>
    </form>
  );
}

/** Une ligne de la mini médiathèque : « Ajouter » si le média est prêt. */
function MiniMediaRow({
  media,
  screenId,
  espaceClientId,
  locale,
}: {
  media: MiniMedia;
  screenId: string;
  espaceClientId: string;
  locale: Locale;
}) {
  const t = translator(locale);
  const [state, action, pending] = useActionState(ajouterMedia, EDITOR_IDLE);
  return (
    <li data-testid="mini-media" className="flex flex-col gap-1.5 border-b border-[#ECE1E6] py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <Thumb url={media.thumbnailUrl} type={media.type} className="h-10 w-16" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-semibold wrap-anywhere">{media.name}</span>
          <span className="text-xs text-[#5E4F59]">
            {media.type === "image" ? t("editor.image") : t("editor.video")}
            {!media.ready && ` · ${media.stateLabel}`}
          </span>
        </div>
        {media.ready ? (
          <form action={action}>
            <input type="hidden" name="screenId" value={screenId} />
            <input type="hidden" name="mediaId" value={media.id} />
            <input type="hidden" name="espaceClientId" value={espaceClientId} />
            <button
              type="submit"
              disabled={pending}
              onClick={acceptFirstClickOnly}
              aria-label={t("editor.addLabel", { name: media.name })}
              className={`${SMALL_BUTTON} border-prune-noir bg-rose hover:bg-rose/90`}
            >
              {pending ? t("editor.adding") : t("editor.add")}
            </button>
          </form>
        ) : (
          <span className="shrink-0 text-xs font-semibold text-prune/70">{t("editor.unavailable")}</span>
        )}
      </div>
      <p role="status" aria-live="polite" className={`text-sm ${state.status === "error" ? ERROR_TEXT : "text-prune/80"}`}>
        {state.message}
      </p>
    </li>
  );
}

/** Mini médiathèque (colonne de droite sur ordinateur). */
export function MiniLibrary({
  screenId,
  espaceClientId,
  media,
  locale = "fr",
}: {
  screenId: string;
  espaceClientId: string;
  media: MiniMedia[];
  locale?: Locale;
}) {
  const t = translator(locale);
  return (
    <section aria-labelledby="titre-mini-mediatheque" className="flex flex-col gap-2 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-mini-mediatheque" className="text-lg font-bold">
        {t("editor.miniLibraryTitle")}
      </h2>
      {media.length === 0 ? (
        <p className="rounded-xl bg-creme p-3 text-sm text-prune">{t("editor.libraryEmpty")}</p>
      ) : (
        <ul aria-label={t("editor.libraryLabel")} className="max-h-[28rem] overflow-y-auto pr-1">
          {media.map((m) => (
            <MiniMediaRow key={m.id} media={m} screenId={screenId} espaceClientId={espaceClientId} locale={locale} />
          ))}
        </ul>
      )}
      <a
        href="/mediatheque"
        className={`inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-2 ${FOCUS}`}
      >
        {t("editor.importLink")}
      </a>
    </section>
  );
}

/**
 * Confirmation d'« Annuler » pendant une publication déjà partie (le worker
 * l'a prise au moins une fois) : la liste
 * revient à la dernière publication terminée, mais la publication en cours
 * peut encore envoyer les modifications à l'écran.
 */
export const PUBLISHING_DISCARD_WARNING = translate("fr", "editor.publishingDiscardWarning");

/** Texte du compteur : « 1 modification pas encore publiée », « 3 modifications… ». */
export function pendingLabel(count: number, locale: Locale = "fr"): string {
  if (count <= 0) return translate(locale, "editor.pending.none");
  return translatePlural(locale, "editor.pending", count);
}

/**
 * Barre du bas : compteur, « Annuler » (avec confirmation) et « Publier sur
 * l'écran ». La question et la barre prennent la même place, et la barre
 * découvre la liste en rétrécissant : après un premier clic sur l'un de ses
 * boutons, la fin du double clic est ignorée où qu'elle tombe (T55). À
 * l'inverse, la fin d'un double clic commencé dans la liste n'y fait rien.
 */
export function PublishBar({
  screenId,
  espaceClientId,
  pendingChanges,
  publishing = false,
  locale = "fr",
}: {
  screenId: string;
  espaceClientId: string;
  pendingChanges: number;
  /**
   * Une publication a réellement démarré (pas seulement « à faire ») : une
   * partie des modifications a pu partir vers l'écran.
   */
  publishing?: boolean;
  /** Langue de la personne connectée (T16b1). */
  locale?: Locale;
}) {
  const t = translator(locale);
  const [state, action, pending] = useActionState(
    (previous: EditorActionState, fd: FormData) =>
      fd.get("intention") === "annuler" ? annulerModifications(previous, fd) : publierEcran(previous, fd),
    EDITOR_IDLE,
  );
  // La confirmation se referme d'elle-même dès qu'une réponse arrive (nouvel état).
  const [confirmFor, setConfirmFor] = useState<EditorActionState | null>(null);
  const confirming = confirmFor === state && pendingChanges > 0;
  const question = useRef<HTMLParagraphElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const backToCancel = useRef(false);
  useEffect(() => {
    if (confirming) question.current?.focus();
    else if (backToCancel.current) {
      // « Non, garder mes modifications » : le focus revient sur « Annuler ».
      backToCancel.current = false;
      cancelButton.current?.focus();
    }
  }, [confirming]);

  return (
    <div
      role="region"
      aria-label={t("editor.publishRegion")}
      className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-2 border-t border-[#ECE1E6] bg-white/95 px-4 py-3 backdrop-blur md:-mx-10 md:px-10"
    >
      <form action={action} className="flex flex-col gap-2">
        <input type="hidden" name="screenId" value={screenId} />
        <input type="hidden" name="espaceClientId" value={espaceClientId} />
        {confirming ? (
          <div className="flex flex-col gap-2 rounded-xl bg-creme p-3 text-prune">
            <p ref={question} tabIndex={-1} className="font-semibold focus:outline-none">
              {pendingChanges === 1
                ? t("editor.discardQuestionSingle")
                : t("editor.discardQuestionMany", { count: pendingChanges })}{" "}
              {publishing ? t("editor.publishingDiscardWarning") : t("editor.discardExplain")}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                name="intention"
                value="annuler"
                disabled={pending}
                onClick={acceptFirstClickOnly}
                className={`min-h-11 rounded-lg bg-prune-noir px-4 text-sm font-semibold text-creme hover:bg-prune disabled:opacity-70 ${FOCUS}`}
              >
                {t("editor.discardYes")}
              </button>
              <button
                type="button"
                onClick={(event) => {
                  if (!acceptFirstClickOnly(event)) return;
                  backToCancel.current = true;
                  setConfirmFor(null);
                }}
                className={SMALL_BUTTON}
              >
                {t("editor.discardNo")}
              </button>
            </div>
          </div>
        ) : (
          // Téléphone (T74) : le compteur sur sa ligne, les deux boutons dessous ; une seule ligne dès 640 px.
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p data-testid="compteur-modifications" className="w-full font-semibold sm:w-auto sm:min-w-0 sm:flex-1">
              {pendingLabel(pendingChanges, locale)}
            </p>
            {pendingChanges > 0 && (
              <button
                type="button"
                ref={cancelButton}
                onClick={(event) => {
                  if (!acceptFirstClickOnly(event)) return;
                  setConfirmFor(state);
                }}
                disabled={pending}
                className={SMALL_BUTTON}
              >
                {t("editor.cancel")}
              </button>
            )}
            <button
              type="submit"
              name="intention"
              value="publier"
              disabled={pending}
              onClick={acceptFirstClickOnly}
              className={`inline-flex min-h-12 flex-1 items-center justify-center rounded-xl border-[1.5px] border-prune-noir bg-rose px-5 text-[15px] font-bold text-prune-noir hover:bg-rose/90 disabled:opacity-70 sm:flex-none ${FOCUS}`}
            >
              {pending ? t("editor.publishing") : t("editor.publish")}
            </button>
          </div>
        )}
      </form>
      <p role="status" aria-live="polite" className={`text-sm ${state.status === "error" ? ERROR_TEXT : "text-prune/80"}`}>
        {state.message}
      </p>
    </div>
  );
}
