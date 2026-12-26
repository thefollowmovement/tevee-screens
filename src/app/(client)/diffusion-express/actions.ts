"use server";
// Actions de la page « Diffusion express » (T10b1 ; la page elle-même : T10b2a).
// Elles ne parlent jamais au serveur des écrans : elles passent par le service
// (`src/server/express/service.ts`), qui écrit en base par la garde d'accès et
// crée la tâche exécutée par le worker.
// - Session obligatoire ; admin hors espace → /admin.
// - Règle des actions faites dans un espace : refus si l'espace affiché
//   (`espaceClientId`) n'est plus celui de la session (autre onglet).
// - Les identifiants viennent du formulaire et sont vérifiés par la garde
//   (format, périmètre du client) : une diffusion, un visuel ou un écran d'un
//   autre client est « introuvable ».
// - « Maintenant » est TOUJOURS l'horloge du serveur : aucune heure courante
//   n'est lue dans le formulaire.
// - Un admin « dans l'espace » d'un client agit pour ce client ; le journal
//   d'audit (écrit par la garde) garde l'admin réel.
// - Réponses dans la langue de la personne connectée (T16b3) : refus par code
//   traduits ici, forme des résultats inchangée (texte).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { AccessDeniedError, EXPRESS_ALREADY_OVER, localizedErrorMessage, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, isSameSpace } from "@/server/auth/next";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { END_FIELD, isExpressEndMode, parseExpressEnd } from "@/server/express/end-input";
import { expressFormMessage } from "@/server/express/rules";
import { CLOSING_END } from "@/server/express/closing-end";
import {
  cancelExpressBroadcast,
  createExpressBroadcast,
  createExpressUntilClosing,
  ExpressFormError,
} from "@/server/express/service";
import type { ExpressActionState, ExpressFormState } from "./express-state";

/** Au-delà, la liste d'écrans envoyée est refusée sans lecture (comme les campagnes). */
const MAX_CHOICES = 200;

async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  const locale: Locale = session.user.locale ?? DEFAULT_LOCALE;
  return { session, locale, sameSpace: isSameSpace(session, formData) };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function list(formData: FormData, name: string): string[] | null {
  const values = formData.getAll(name);
  if (values.length > MAX_CHOICES || values.some((v) => typeof v !== "string")) return null;
  return values as string[];
}

const formError = (message: string, errors: ExpressFormState["errors"] = {}): ExpressFormState => ({
  status: "error",
  message,
  errors,
});

function revalidateExpress(): void {
  revalidatePath("/diffusion-express");
}

/**
 * Lance une diffusion express qui commence maintenant (horloge du serveur).
 * Champs : `mediaId`, `screenIds` (plusieurs), `fin` = `duree` (`dureeMinutes`)
 * | `heure` (`heureFin`, « HH:MM » de Paris) | `date` (`dateFin`,
 * « AAAA-MM-JJTHH:MM » de Paris) | `fermeture` (chaque écran jusqu'à la
 * prochaine fermeture de son restaurant, T10b2b). Refus : un message par champ.
 */
export async function lancerDiffusion(_prev: ExpressFormState, formData: FormData): Promise<ExpressFormState> {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return formError(translate(locale, "error.otherTab"));
  const screenIds = list(formData, "screenIds");
  if (!screenIds) return formError(translate(locale, "expressAction.formBroken"));
  const mediaId = text(formData, "mediaId");
  const mode = text(formData, "fin").trim();
  const now = new Date();
  const untilClosing = mode === CLOSING_END;
  const end = untilClosing
    ? ({ ok: true, endsAt: now, field: "fin" } as const)
    : parseExpressEnd(
    {
      fin: mode,
      dureeMinutes: text(formData, "dureeMinutes"),
      heureFin: text(formData, "heureFin"),
      dateFin: text(formData, "dateFin"),
    },
    now,
    locale,
  );
  // Reprise T10b1 : un écran envoyé deux fois → message sous le champ des écrans.
  const duplicated = new Set(screenIds).size !== screenIds.length;
  if (!end.ok || duplicated) {
    const errors: ExpressFormState["errors"] = end.ok ? {} : { [end.field]: end.message };
    if (mediaId === "") errors.mediaId = expressFormMessage("mediaMissing", locale);
    if (screenIds.length === 0) errors.screenIds = expressFormMessage("screensMissing", locale);
    if (duplicated) errors.screenIds = translate(locale, "expressAction.screenTwice");
    return formError(translate(locale, "expressAction.formInvalid"), errors);
  }
  try {
    // `now` vient de l'horloge du serveur (ci-dessus), jamais du formulaire.
    if (untilClosing) await createExpressUntilClosing(session.ctx, { mediaId, screenIds }, { now });
    else await createExpressBroadcast(session.ctx, { mediaId, screenIds, endsAt: end.endsAt }, { now });
  } catch (cause) {
    if (cause instanceof ExpressFormError) {
      const { endsAt, ...others } = cause.localizedErrors(locale);
      const endField = isExpressEndMode(mode) ? END_FIELD[mode] : "fin";
      return formError(translate(locale, "expressAction.formInvalid"), endsAt ? { ...others, [endField]: endsAt } : others);
    }
    if (cause instanceof NotFoundError) return formError(translate(locale, "expressAction.choiceNotFound"));
    if (cause instanceof ValidationError || cause instanceof AccessDeniedError) {
      return formError(localizedErrorMessage(locale, cause));
    }
    console.error(`Lancement d'une diffusion express impossible\u00a0: ${safeErrorLabel(cause)}.`);
    return formError(translate(locale, "expressAction.unexpectedLaunch"));
  }
  revalidateExpress();
  return { status: "ok", message: translate(locale, "expressAction.launchRequested"), errors: {} };
}

/** Arrête une diffusion en attente ou en cours (champ `id`) : la tâche la retire des écrans. */
export async function annulerDiffusion(_prev: ExpressActionState, formData: FormData): Promise<ExpressActionState> {
  const { session, locale, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return { status: "error", message: translate(locale, "error.otherTab") };
  try {
    // Pas d'option `now` : l'annulation compare la fin à l'horloge du serveur.
    await cancelExpressBroadcast(session.ctx, text(formData, "id"));
  } catch (cause) {
    if (cause instanceof NotFoundError) return { status: "error", message: translate(locale, "expressAction.notFound") };
    if (cause instanceof ValidationError &&
      (cause.messageRef?.key === "expressError.alreadyOver" || cause.message === EXPRESS_ALREADY_OVER)) {
      return { status: "error", message: translate(locale, "expressAction.alreadyOver") };
    }
    if (cause instanceof ValidationError || cause instanceof AccessDeniedError) {
      return { status: "error", message: localizedErrorMessage(locale, cause) };
    }
    console.error(`Arrêt d'une diffusion express impossible\u00a0: ${safeErrorLabel(cause)}.`);
    return { status: "error", message: translate(locale, "expressAction.unexpectedCancel") };
  }
  revalidateExpress();
  return { status: "ok", message: translate(locale, "expressAction.cancelRequested") };
}
