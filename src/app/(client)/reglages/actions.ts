"use server";
// Action de la page de réglage des restaurants du commerçant (T15a2) : nom et
// heure de fermeture (ou « Ouvert 24 h/24 », T15d) d'UN restaurant. Rien n'est envoyé aux écrans.
// - Session obligatoire ; admin hors espace → /admin.
// - Règle des actions faites dans un espace : refus si l'espace affiché
//   (`espaceClientId`) n'est plus celui de la session (autre onglet).
// - Le restaurant vient du formulaire et est vérifié par la garde : celui
//   d'un autre client est « introuvable ». Le commerçant ne peut pas créer de
//   restaurant (réservé à l'équipe Tevee).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { RestaurantFormState } from "@/components/restaurant-form-state";
import { AccessDeniedError, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
import { saveRestaurantSettings } from "@/server/restaurants/settings";

// Sans le mot « restaurant » : un commerçant à un seul restaurant ne le voit jamais.
const RESTAURANT_NOT_FOUND_MESSAGE = "Élément introuvable. Rechargez la page.";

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
  if (!isSameSpace(session, formData)) return { status: "error", message: OTHER_TAB_ERROR };

  // « nom » absent : commerçant à un seul restaurant, le nom ne change pas.
  const nom = text(formData, "nom");
  // Bouton « Effacer l'heure » : heure de fermeture vidée (pas indiquée).
  const fermeture = text(formData, "effacer") === "1" ? "" : (text(formData, "fermeture") ?? "");
  // Case « Ouvert 24 h/24 » : cochée → l'heure est ignorée (gardée en base).
  const ouvert24h = text(formData, "ouvert24h") === "1";
  try {
    await saveRestaurantSettings(session.ctx, text(formData, "restaurantId") ?? "", {
      ...(nom !== undefined ? { name: nom } : {}),
      closingTime: fermeture,
      openAllDay: ouvert24h,
    });
  } catch (error) {
    const values = { ...(nom !== undefined ? { nom } : {}), fermeture, ouvert24h };
    if (error instanceof NotFoundError) return { status: "error", message: RESTAURANT_NOT_FOUND_MESSAGE, values };
    if (error instanceof ValidationError || error instanceof AccessDeniedError) {
      return { status: "error", message: error.message, values };
    }
    throw error;
  }
  revalidatePath("/reglages");
  revalidatePath("/ecrans");
  return {
    status: "ok",
    message: ouvert24h
      ? "Enregistré : ouvert 24 h/24."
      : fermeture === ""
        ? "Enregistré : heure de fermeture effacée." : `Enregistré : fermeture à ${fermeture.trim()}.`,
  };
}
