"use server";
// Actions de l'équipe Tevee (hors de l'espace d'un client) : attribution d'un
// écran, retrait, changement de client, relance d'une préparation ; création,
// désactivation et réactivation des clients et de leurs utilisateurs ;
// restaurants d'un client (création, réglages, changement de restaurant d'un
// écran — T15a2, rien dans Xibo).
//
// Accès (vérifié ici AVANT de lire le formulaire, puis par la garde) :
// non connecté → /connexion ; client ou admin dans l'espace d'un client → 404.
// Les droits viennent toujours de la session, jamais du formulaire.
// Aucune action n'appelle Xibo : l'attribution crée une tâche que le worker
// exécute (préparation suivie sur la page de l'écran).
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { AccessDeniedError, getDataAccess, NotFoundError, ValidationError } from "@/server/auth";
import { getAuthService, getCurrentSession } from "@/server/auth/next";
import { createClient, setClientActive, setClientUserActive } from "@/server/admin/management";
import type { RestaurantFormState } from "@/components/restaurant-form-state";
import { saveRestaurantSettings } from "@/server/restaurants/settings";
import { assignScreen, moveScreenToRestaurant, unassignScreen } from "@/server/screens/assignment";

export type AdminFormState = { status: "idle" } | { status: "error"; message: string };

export type UserFormState =
  | { status: "idle" }
  | { status: "error"; message: string }
  /** Mot de passe initial : renvoyé une seule fois, jamais enregistré en clair. */
  | { status: "created"; email: string; name: string; initialPassword: string };

/** Équipe Tevee hors de l'espace d'un client, sinon 404 (ou /connexion). */
async function globalAdminSession() {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin" || session.actingAs) notFound();
  return session;
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/** Champ caché « valeur attendue » : chaîne vide = aucune. */
function optional(formData: FormData, key: string): string | null {
  const value = text(formData, key);
  return value === "" ? null : value;
}

function expectation(formData: FormData) {
  return { clientId: optional(formData, "attenduClientId"), latestJobId: optional(formData, "attenduTacheId") };
}

const SCREEN_NOT_FOUND = "Cet écran est introuvable. Rechargez la page.";
const CLIENT_NOT_FOUND = "Ce client est introuvable ou désactivé. Rechargez la page.";
const RESTAURANT_NOT_FOUND = "Ce restaurant est introuvable. Rechargez la page.";

/** Erreurs prévues → message lisible ; les autres remontent (page d'erreur). */
function failure(error: unknown, notFoundMessage: string): AdminFormState {
  if (error instanceof NotFoundError) {
    const message = error.message.startsWith("Client")
      ? CLIENT_NOT_FOUND
      : error.message.startsWith("Restaurant")
        ? RESTAURANT_NOT_FOUND
        : notFoundMessage;
    return { status: "error", message };
  }
  if (error instanceof ValidationError || error instanceof AccessDeniedError) {
    return { status: "error", message: error.message };
  }
  throw error;
}

const screenPage = (id: string) => `/admin/ecrans/${encodeURIComponent(id)}`;

/**
 * Choix « client » du formulaire d'attribution : « idClient » (client à un
 * seul restaurant, pris d'office) ou « idClient:idRestaurant ». Le restaurant
 * est ensuite vérifié par la garde (il doit appartenir à ce client).
 */
function assignmentTarget(value: string): { clientId: string; restaurantId?: string } {
  const separator = value.indexOf(":");
  if (separator === -1) return { clientId: value };
  const restaurantId = value.slice(separator + 1);
  return { clientId: value.slice(0, separator), ...(restaurantId !== "" ? { restaurantId } : {}) };
}

/**
 * Attribuer un écran à un client (écran détecté) ou le changer de client :
 * client et restaurant, nom affiché, et l'état de l'écran vu par l'admin
 * (anti double clic). Succès : page de l'écran, avec le suivi de la préparation.
 */
export async function attribuerEcran(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  const screenId = text(formData, "screenId");
  const { clientId, restaurantId } = assignmentTarget(text(formData, "clientId"));
  if (clientId === "") return { status: "error", message: "Choisissez un client." };
  try {
    await assignScreen(session.ctx, screenId, clientId, text(formData, "nom"), {
      expected: expectation(formData),
      ...(restaurantId !== undefined ? { restaurantId } : {}),
    });
  } catch (error) {
    return failure(error, SCREEN_NOT_FOUND);
  }
  redirect(`${screenPage(screenId)}?demande=attribution`);
}

/** Retirer un écran de son client (confirmation demandée par l'interface). */
export async function retirerEcran(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  const screenId = text(formData, "screenId");
  try {
    await unassignScreen(session.ctx, screenId, { expected: expectation(formData) });
  } catch (error) {
    return failure(error, SCREEN_NOT_FOUND);
  }
  redirect(`${screenPage(screenId)}?demande=retrait`);
}

/**
 * Relancer la préparation (ou le retrait) après un échec : même client, même
 * nom. La tâche est idempotente : rien n'est créé en double dans Xibo.
 */
export async function relancerPreparation(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  const screenId = text(formData, "screenId");
  const expected = expectation(formData);
  try {
    const screen = await getDataAccess().screens.get(session.ctx, screenId);
    if (screen.clientId === null) {
      await unassignScreen(session.ctx, screen.id, { expected });
    } else {
      await assignScreen(session.ctx, screen.id, screen.clientId, screen.name, { expected });
    }
  } catch (error) {
    return failure(error, SCREEN_NOT_FOUND);
  }
  redirect(`${screenPage(screenId)}?demande=relance`);
}

/** Créer un client (nom, ville facultative). */
export async function creerClient(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  let id: string;
  try {
    id = (await createClient(session.ctx, { name: formData.get("nom"), city: formData.get("ville") })).id;
  } catch (error) {
    return failure(error, CLIENT_NOT_FOUND);
  }
  redirect(`/admin/clients/${encodeURIComponent(id)}?client=cree`);
}

async function changeClientState(formData: FormData, active: boolean): Promise<void> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  try {
    await setClientActive(session.ctx, clientId, active);
  } catch (error) {
    if (error instanceof NotFoundError) redirect("/admin/clients?erreur=client-introuvable");
    if (error instanceof ValidationError || error instanceof AccessDeniedError) redirect("/admin/clients?erreur=refuse");
    throw error;
  }
  redirect(`/admin/clients/${encodeURIComponent(clientId)}?client=${active ? "reactive" : "desactive"}`);
}

export async function desactiverClient(formData: FormData): Promise<void> {
  await changeClientState(formData, false);
}

export async function reactiverClient(formData: FormData): Promise<void> {
  await changeClientState(formData, true);
}

/**
 * Créer un utilisateur pour un client. Le mot de passe initial est généré,
 * haché par better-auth, et renvoyé UNE fois dans la réponse (jamais dans
 * l'adresse, ni dans un journal, ni dans l'audit).
 */
export async function creerUtilisateur(_prev: UserFormState, formData: FormData): Promise<UserFormState> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  try {
    const { user, initialPassword } = await getAuthService().createClientUser(session.ctx, {
      clientId,
      email: formData.get("email"),
      name: formData.get("nom"),
    });
    revalidatePath(`/admin/clients/${encodeURIComponent(clientId)}`);
    return { status: "created", email: user.email, name: user.name, initialPassword };
  } catch (error) {
    return failure(error, CLIENT_NOT_FOUND);
  }
}

async function changeUserState(formData: FormData, active: boolean): Promise<void> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  const back = `/admin/clients/${encodeURIComponent(clientId)}`;
  let ownerId: string | null;
  try {
    ownerId = (await setClientUserActive(session.ctx, text(formData, "userId"), active)).clientId;
  } catch (error) {
    if (error instanceof NotFoundError) redirect(`${back}?erreur=utilisateur-introuvable`);
    if (error instanceof ValidationError || error instanceof AccessDeniedError) redirect(`${back}?erreur=refuse`);
    throw error;
  }
  // Retour sur la page du client de l'utilisateur (pas celle annoncée par le formulaire).
  redirect(`/admin/clients/${encodeURIComponent(ownerId ?? clientId)}?utilisateur=${active ? "reactive" : "desactive"}`);
}

export async function desactiverUtilisateur(formData: FormData): Promise<void> {
  await changeUserState(formData, false);
}

export async function reactiverUtilisateur(formData: FormData): Promise<void> {
  await changeUserState(formData, true);
}

const clientPage = (id: string) => `/admin/clients/${encodeURIComponent(id)}`;

/** Erreur d'un formulaire de restaurant (avec la saisie à conserver), ou erreur inattendue relancée. */
function restaurantFailure(error: unknown, values?: { nom?: string; fermeture?: string }): RestaurantFormState {
  const result = failure(error, RESTAURANT_NOT_FOUND);
  return result.status === "error" ? { ...result, ...(values ? { values } : {}) } : result;
}

/** Ajouter un restaurant à un client (nom). */
export async function creerRestaurant(_prev: RestaurantFormState, formData: FormData): Promise<RestaurantFormState> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  const nom = text(formData, "nom");
  try {
    const restaurant = await getDataAccess().restaurants.create(session.ctx, clientId, nom);
    revalidatePath(clientPage(restaurant.clientId));
    return { status: "ok", message: `Restaurant « ${restaurant.name} » ajouté.` };
  } catch (error) {
    return restaurantFailure(error, { nom });
  }
}

/** Renommer un restaurant et régler son heure de fermeture (vide : pas indiquée). */
export async function modifierRestaurant(_prev: RestaurantFormState, formData: FormData): Promise<RestaurantFormState> {
  const session = await globalAdminSession();
  const nom = text(formData, "nom");
  // Bouton « Effacer l'heure » : heure de fermeture vidée (pas indiquée).
  const fermeture = text(formData, "effacer") === "1" ? "" : text(formData, "fermeture");
  try {
    const restaurant = await saveRestaurantSettings(session.ctx, text(formData, "restaurantId"), {
      name: nom,
      closingTime: fermeture,
    });
    revalidatePath(clientPage(restaurant.clientId));
    return { status: "ok", message: `Restaurant « ${restaurant.name} » enregistré.` };
  } catch (error) {
    return restaurantFailure(error, { nom, fermeture });
  }
}

/**
 * Ranger un écran déjà attribué dans un autre restaurant de SON client. Pas
 * une nouvelle attribution : aucune tâche, rien ne change dans Xibo.
 */
export async function changerRestaurantEcran(_prev: RestaurantFormState, formData: FormData): Promise<RestaurantFormState> {
  const session = await globalAdminSession();
  const restaurantId = text(formData, "restaurantId");
  try {
    const screen = await moveScreenToRestaurant(session.ctx, text(formData, "screenId"), restaurantId);
    const restaurant = await getDataAccess().restaurants.get(session.ctx, screen.restaurantId ?? restaurantId);
    revalidatePath(clientPage(restaurant.clientId));
    revalidatePath(screenPage(screen.id));
    return { status: "ok", message: `Écran « ${screen.name} » rangé dans « ${restaurant.name} ».` };
  } catch (error) {
    if (error instanceof NotFoundError && !error.message.startsWith("Restaurant")) {
      return { status: "error", message: SCREEN_NOT_FOUND };
    }
    return restaurantFailure(error);
  }
}
