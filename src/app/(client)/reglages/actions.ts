"use server";
// Action de la page de réglage des restaurants du commerçant (T15a2) : nom et
// heure de fermeture (ou « Ouvert 24 h/24 », T15d) d'UN restaurant. Rien n'est envoyé aux écrans.
// - Session obligatoire ; admin hors espace → /admin.
// - Règle des actions faites dans un espace : refus si l'espace affiché
//   (`espaceClientId`) n'est plus celui de la session (autre onglet).
// - Le restaurant vient du formulaire et est vérifié par la garde : celui
//   d'un autre client est « introuvable ». Le commerçant ne peut pas créer de
//   restaurant (réservé à l'équipe Tevee).
//
// Langue (T16a) : `changerLangue` change la langue enregistrée de la personne
// connectée, et d'elle seule.
//
// Messages (T16a) : rendus par CODE puis traduits dans la langue de la
// personne connectée au moment de répondre (voir docs/decisions.md, T16a).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { RestaurantFormState } from "@/components/restaurant-form-state";
import { DEFAULT_LOCALE, isLocale, translate } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { AccessDeniedError, getDataAccess, localizedErrorMessage, NotFoundError, ValidationError } from "@/server/auth";
import { getAuthService, getCurrentSession, isSameSpace } from "@/server/auth/next";
import type { ChangePasswordResult } from "@/server/auth/session";
import { saveRestaurantSettings } from "@/server/restaurants/settings";
import { actionFailure } from "../../action-failure";
import type { PasswordFormState } from "./password-form-state";

function text(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === "string" ? value : undefined;
}

export async function enregistrerRestaurant(
  _previous: RestaurantFormState,
  formData: FormData,
): Promise<RestaurantFormState> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  if (!isSameSpace(session, formData)) return { status: "error", message: translate(locale, "error.otherTab") };

  // « nom » absent : commerçant à un seul restaurant, le nom ne change pas.
  const nom = text(formData, "nom");
  // Bouton « Effacer l'heure » : heure de fermeture vidée (pas indiquée).
  const fermeture = text(formData, "effacer") === "1" ? "" : (text(formData, "fermeture") ?? "");
  // Case « Ouvert 24 h/24 » : cochée → l'heure est ignorée (gardée en base).
  const ouvert24h = text(formData, "ouvert24h") === "1";
  const restaurantId = text(formData, "restaurantId") ?? "";
  // Heure enregistrée avant : « effacée » seulement s'il y en avait une (T51).
  let hadClosingTime = false;
  try {
    if (!ouvert24h && fermeture === "") {
      hadClosingTime = (await getDataAccess().restaurants.get(session.ctx, restaurantId)).closingTime !== null;
    }
    await saveRestaurantSettings(session.ctx, restaurantId, {
      ...(nom !== undefined ? { name: nom } : {}),
      closingTime: fermeture,
      openAllDay: ouvert24h,
    });
  } catch (error) {
    const values = { ...(nom !== undefined ? { nom } : {}), fermeture, ouvert24h };
    // Sans le mot « restaurant » : un commerçant à un seul restaurant ne le voit jamais.
    if (error instanceof NotFoundError) {
      return { status: "error", message: translate(locale, "error.itemNotFound"), values };
    }
    if (error instanceof ValidationError || error instanceof AccessDeniedError) {
      return { status: "error", message: localizedErrorMessage(locale, error), values };
    }
    throw actionFailure("Réglage d'un restaurant", error);
  }
  revalidatePath("/reglages");
  revalidatePath("/ecrans");
  return {
    status: "ok",
    message: ouvert24h
      ? translate(locale, "settings.saved.openAllDay")
      : fermeture === ""
        ? translate(locale, hadClosingTime ? "settings.saved.cleared" : "settings.saved.notSet")
        : translate(locale, "settings.saved.closesAt", { time: formatWallTime(locale, fermeture.trim()) }),
  };
}

/**
 * « Changer mon mot de passe » (T67) : celui de la personne connectée, et
 * d'elle seule. Équipe Tevee dans l'espace d'un client : refusé (elle
 * changerait le sien en croyant changer celui du client). Les mots de passe
 * saisis ne sont jamais renvoyés dans la réponse.
 */
export async function changerMotDePasse(_previous: PasswordFormState, formData: FormData): Promise<PasswordFormState> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const refused = (message: string): PasswordFormState => ({ status: "error", field: null, message });
  // Autre compte connecté dans un autre onglet : pas « mot de passe faux ».
  if (!isSameSpace(session, formData)) return refused(translate(locale, "error.otherTab"));
  if (session.actingAs) return refused(translate(locale, "error.accessDenied"));
  let result: ChangePasswordResult;
  try {
    result = await getAuthService().changeOwnPassword(session, {
      current: formData.get("motDePasseActuel"),
      next: formData.get("nouveauMotDePasse"),
      confirm: formData.get("confirmation"),
    });
  } catch (error) {
    throw actionFailure("Changement de mot de passe", error);
  }
  if (result.ok) return { status: "ok", message: translate(locale, "settings.password.done") };
  if (result.reason === "signed_out") redirect("/connexion");
  return { status: "error", field: result.field, message: result.message };
}

/**
 * Langue de l'interface (T16a) : enregistrée pour la personne connectée
 * seulement (`users.setOwnLocale` : la ligne de `session.ctx.userId`, jamais
 * un identifiant du formulaire). Un admin dans l'espace d'un client change SA
 * langue. Effet immédiat : toutes les pages sont recalculées. Valeur
 * inconnue : rien n'est changé.
 */
export async function changerLangue(formData: FormData): Promise<void> {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  const locale = formData.get("langue");
  if (!isLocale(locale)) return;
  try {
    await getDataAccess().users.setOwnLocale(session.ctx, locale);
  } catch (error) {
    throw actionFailure("Changement de langue", error);
  }
  revalidatePath("/", "layout");
}
