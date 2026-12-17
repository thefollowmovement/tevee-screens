// Service de la diffusion express (T10a), appelé par l'interface (T10b).
//
// Tout passe par la garde (`src/server/auth/`) : un client ne voit et
// n'annule que ses diffusions, et n'y met que son média et ses écrans (sinon
// « introuvable », sans révéler l'existence). Créer ou annuler crée la tâche
// `sync_express` dans la même transaction ; le worker
// (src/worker/jobs/express.ts) fait ensuite le travail dans Xibo.
import "server-only";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import {
  ExpressFieldError,
  getDataAccess,
  localizedErrorMessage,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type ExpressBroadcast,
  type Job,
} from "@/server/auth";
import {
  checkExpressEnd,
  expressFormMessage,
  expressGroup,
  type ExpressField,
  type ExpressFormErrors,
  type ExpressFormProblem,
} from "./rules";
import { expressDisplayStatus } from "./display";
import { closingPlan, closingRefusal, type ClosingRestaurant } from "./closing-end";

export interface ExpressFormInput {
  mediaId: string;
  screenIds: readonly string[];
  endsAt: Date;
  /** Admin global seulement : client de la diffusion. */
  clientId?: string;
}

/** Texte d'un refus, fabriqué dans la langue demandée (T16b3). */
export type LocalizedText = (locale: Locale) => string;

/**
 * Saisie refusée : un message par champ, à afficher sous chaque champ du
 * formulaire. `errors` = textes français (compatibilité) ;
 * `localizedErrors(langue)` = les mêmes refus dans la langue de la personne
 * (codes du dictionnaire, noms saisis jamais traduits).
 */
export class ExpressFormError extends ValidationError {
  override name = "ExpressFormError";
  readonly errors: ExpressFormErrors;
  readonly #texts: Partial<Record<ExpressField, LocalizedText>>;
  constructor(texts: Partial<Record<ExpressField, LocalizedText>>) {
    const errors: ExpressFormErrors = {};
    for (const [field, text] of Object.entries(texts) as [ExpressField, LocalizedText][]) errors[field] = text("fr");
    super(Object.values(errors)[0] ?? { key: "expressError.invalid" });
    this.errors = errors;
    this.#texts = texts;
  }

  /** Refus par champ dans la langue demandée (français : identique à `errors`). */
  localizedErrors(locale: Locale = DEFAULT_LOCALE): ExpressFormErrors {
    const errors: ExpressFormErrors = {};
    for (const [field, text] of Object.entries(this.#texts) as [ExpressField, LocalizedText][]) errors[field] = text(locale);
    return errors;
  }
}

const problem = (code: ExpressFormProblem): LocalizedText => (locale) => expressFormMessage(code, locale);

/** Refus de la garde sur un champ → erreur de formulaire (code traduit à l'affichage). */
function fieldError(error: ExpressFieldError): ExpressFormError {
  return new ExpressFormError({ [error.field]: (locale: Locale) => localizedErrorMessage(locale, error) });
}

export interface ServiceOptions {
  data?: DataAccess;
  now?: Date;
}

/** Nombre maximal de diffusions « récentes » renvoyées par la liste. */
export const RECENT_LIMIT = 20;

export interface ExpressListItem extends ExpressBroadcast {
  screenIds: string[];
}

export interface ExpressList {
  current: ExpressListItem[];
  upcoming: ExpressListItem[];
  recent: ExpressListItem[];
}

/**
 * Nouvelle diffusion, qui commence maintenant. Fin entre maintenant + 5 min et
 * maintenant + 7 jours ; au moins un écran ; média du client, déjà envoyé et
 * pas en suppression ; écrans du client et préparés.
 */
export async function createExpressBroadcast(
  ctx: AccessContext,
  input: ExpressFormInput,
  options: ServiceOptions = {},
): Promise<{ broadcast: ExpressBroadcast; job: Job }> {
  const data = options.data ?? getDataAccess();
  const now = options.now ?? new Date();
  const errors: Partial<Record<ExpressField, LocalizedText>> = {};
  if (typeof input?.mediaId !== "string" || input.mediaId === "") errors.mediaId = problem("mediaMissing");
  if (!Array.isArray(input?.screenIds) || input.screenIds.length === 0) {
    errors.screenIds = problem("screensMissing");
  } else if (input.screenIds.some((id) => typeof id !== "string")) {
    throw new ValidationError({ key: "expressError.invalid" });
  }
  const endError = checkExpressEnd(input?.endsAt, now);
  if (endError) errors.endsAt = problem(endError);
  if (Object.keys(errors).length > 0) throw new ExpressFormError(errors);
  try {
    return await data.expressBroadcasts.createWithSyncJob(ctx, {
      mediaId: input.mediaId,
      screenIds: input.screenIds,
      startsAt: now,
      endsAt: input.endsAt,
      clientId: input.clientId,
    });
  } catch (error) {
    if (error instanceof ExpressFieldError) throw fieldError(error);
    throw error;
  }
}

export interface ExpressClosingInput {
  mediaId: string;
  screenIds: readonly string[];
  /** Admin global seulement : client de la diffusion. */
  clientId?: string;
}

/**
 * « Jusqu'à la fermeture » (T10b2b) : chaque écran s'arrête à la prochaine
 * fermeture de SON restaurant (horloge du serveur). Une diffusion par heure de
 * fin distincte, toutes créées dans une seule transaction par la garde (tout
 * ou rien, « la plus récente remplace », une tâche par diffusion). Un
 * restaurant coché sans heure de fermeture, déjà fermé ou ouvert 24 h/24 : refus de tout
 * l'envoi (message sous le champ de fin). Écran ou restaurant d'un autre
 * client : « introuvable ».
 */
export async function createExpressUntilClosing(
  ctx: AccessContext,
  input: ExpressClosingInput,
  options: ServiceOptions = {},
): Promise<{ broadcast: ExpressBroadcast; job: Job }[]> {
  const data = options.data ?? getDataAccess();
  const now = options.now ?? new Date();
  const errors: Partial<Record<ExpressField, LocalizedText>> = {};
  if (typeof input?.mediaId !== "string" || input.mediaId === "") errors.mediaId = problem("mediaMissing");
  if (!Array.isArray(input?.screenIds) || input.screenIds.length === 0) {
    errors.screenIds = problem("screensMissing");
  } else if (input.screenIds.some((id) => typeof id !== "string")) {
    throw new ValidationError({ key: "expressError.invalid" });
  }
  if (errors.screenIds) throw new ExpressFormError(errors);
  // Écrans et restaurants lus par la garde : seulement ceux du périmètre.
  const [screenRows, restaurantRows] = await Promise.all([
    data.screens.list(ctx),
    data.restaurants.list(ctx, input.clientId !== undefined ? { clientId: input.clientId } : {}),
  ]);
  const screenById = new Map(screenRows.map((s) => [s.id, s]));
  const restaurantById = new Map(restaurantRows.map((r) => [r.id, r]));
  const byRestaurant = new Map<string, string[]>();
  for (const id of input.screenIds) {
    const screen = screenById.get(id);
    const restaurant = screen?.restaurantId ? restaurantById.get(screen.restaurantId) : undefined;
    if (!screen || !restaurant || (input.clientId !== undefined && screen.clientId !== input.clientId)) {
      throw new NotFoundError("écran");
    }
    byRestaurant.set(restaurant.id, [...(byRestaurant.get(restaurant.id) ?? []), id]);
  }
  const chosen: ClosingRestaurant[] = [...byRestaurant.keys()]
    .map((id) => restaurantById.get(id)!)
    .sort((a, b) => a.name.localeCompare(b.name, "fr"))
    .map((r) => ({ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }));
  const plan = closingPlan(chosen, now);
  const single = restaurantRows.length <= 1;
  if (closingRefusal(plan, single)) errors.endsAt = (locale) => closingRefusal(plan, single, locale) ?? "";
  if (Object.keys(errors).length > 0) throw new ExpressFormError(errors);
  // Un groupe par heure de fin (deux restaurants qui ferment à la même heure : une diffusion).
  const groups = new Map<number, { screenIds: string[]; endsAt: Date }>();
  for (const end of plan.ends) {
    const endError = checkExpressEnd(end.endsAt, now);
    if (endError) throw new ExpressFormError({ endsAt: problem(endError) });
    const group = groups.get(end.endsAt.getTime()) ?? { screenIds: [], endsAt: end.endsAt };
    group.screenIds.push(...byRestaurant.get(end.restaurantId)!);
    groups.set(end.endsAt.getTime(), group);
  }
  try {
    return await data.expressBroadcasts.createGroupsWithSyncJob(ctx, {
      mediaId: input.mediaId,
      startsAt: now,
      clientId: input.clientId,
      groups: [...groups.values()].sort((a, b) => a.endsAt.getTime() - b.endsAt.getTime()),
    });
  } catch (error) {
    if (error instanceof ExpressFieldError) throw fieldError(error);
    throw error;
  }
}

/**
 * Annulation : seulement une diffusion en attente ou en cours dont la fin
 * n'est pas passée (sinon « Cette
 * diffusion est déjà terminée. »). La tâche retire la diffusion des écrans.
 */
export function cancelExpressBroadcast(
  ctx: AccessContext,
  id: string,
  options: ServiceOptions = {},
): Promise<{ broadcast: ExpressBroadcast; job: Job }> {
  return (options.data ?? getDataAccess()).expressBroadcasts.requestCancel(ctx, id, options.now ?? new Date());
}

/**
 * Diffusions du périmètre : en cours, à venir, récentes (les 20 dernières, plus
 * celles, plus anciennes, peut-être encore à l'écran : « Arrêt en cours » et
 * « Peut-être en cours »).
 */
export async function listExpressBroadcasts(ctx: AccessContext, options: ServiceOptions = {}): Promise<ExpressList> {
  const data = options.data ?? getDataAccess();
  const now = options.now ?? new Date();
  const rows = await data.expressBroadcasts.list(ctx);
  const result: ExpressList = { current: [], upcoming: [], recent: [] };
  const grouped = rows.map((row) => ({ row, group: expressGroup(row, now) }));
  const recent = grouped.filter((g) => g.group === "recent");
  // Au-delà des 20 récentes, une diffusion « Arrêt en cours » reste listée
  // (reprise T10b1) : sinon son bouton « Réessayer l'arrêt » disparaîtrait.
  // De même « Peut-être en cours » (T75b) : lancement en échec sans réponse
  // claire, à ses heures seulement (7 jours au plus, donc peu de lignes).
  // Même règle que l'affichage (`expressDisplayStatus`), dernière tâche lue
  // par la garde, seulement pour ces diffusions hors limite.
  const older = recent
    .slice(RECENT_LIMIT)
    .filter(({ row }) => row.status === "cancelled" || (row.status === "failed" && row.startsAt <= now && now < row.endsAt));
  const olderJobs =
    older.length > 0
      ? await data.expressBroadcasts.latestSyncJobs(
          ctx,
          older.map((g) => g.row.id),
        )
      : new Map();
  const kept = [
    ...grouped.filter((g) => g.group !== "recent"),
    ...recent.slice(0, RECENT_LIMIT),
    ...older.filter((g) => ["stopping", "uncertain"].includes(expressDisplayStatus(g.row, olderJobs.get(g.row.id), now).status)),
  ];
  const screens = await data.expressBroadcasts.screensByBroadcast(
    ctx,
    kept.map((g) => g.row.id),
  );
  for (const { row, group } of kept) result[group].push({ ...row, screenIds: screens.get(row.id) ?? [] });
  // En cours et à venir : la plus proche d'abord ; récentes : la plus récente d'abord (ordre de `list`).
  result.current.sort((a, b) => a.endsAt.getTime() - b.endsAt.getTime());
  result.upcoming.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return result;
}
