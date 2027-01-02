"use server";
// Actions de l'équipe Tevee (hors de l'espace d'un client) : attribution d'un
// écran, retrait, changement de client, relance d'une préparation ; création,
// désactivation et réactivation des clients et de leurs utilisateurs ;
// nouveau mot de passe initial d'un utilisateur (T52) ; adresse e-mail d'un
// compte (T151b) ;
// restaurants d'un client (création, réglages, changement de restaurant d'un
// écran — T15a2, rien dans Xibo) ; restaurants d'un compte gérant (T15c3) ;
// « Revérifier » un écran (T13b, tâche de lecture seule exécutée par le worker) ;
// « Relancer l'arrêt » d'un client désactivé (T33).
//
// Accès (vérifié ici AVANT de lire le formulaire, puis par la garde) :
// non connecté → /connexion ; client ou admin dans l'espace d'un client → 404.
// Les droits viennent toujours de la session, jamais du formulaire.
// Aucune action n'appelle Xibo : l'attribution crée une tâche que le worker
// exécute (préparation suivie sur la page de l'écran).
//
// Messages (T16c1) : rendus dans la langue de l'admin connecté au moment de
// répondre (codes du dictionnaire de l'équipe Tevee ; refus de la garde par
// `localizedErrorMessage`, générique en anglais pour un refus sans code).
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import {
  AccessDeniedError,
  getDataAccess,
  localizedErrorMessage,
  NotFoundError,
  ScreenInCampaignsError,
  ValidationError,
  type AccessContext,
  type ClientStopRetry,
} from "@/server/auth";
import { getAuthService, getCurrentSession, getEmailChangeService, getInvitationService } from "@/server/auth/next";
import { createClient, retryClientStop, setClientActive, setClientUserActive } from "@/server/admin/management";
import type { RestaurantFormState } from "@/components/restaurant-form-state";
import { saveRestaurantSettings } from "@/server/restaurants/settings";
import { assignScreen, moveScreenToRestaurant, unassignScreen } from "@/server/screens/assignment";
import { actionFailure } from "../action-failure";
import { restaurantAccessLabel, restaurantAccessSentence } from "./clients/acces";

/** Lien montré sous un refus (T108a : campagnes qui retiennent un écran). */
export interface AdminErrorLink {
  /** Clé unique du lien dans la liste (T149 : identifiant de la campagne ; deux campagnes peuvent avoir le même nom). */
  id: string;
  href: string;
  label: string;
}

export type AdminFormState = { status: "idle" } | { status: "error"; message: string; links?: AdminErrorLink[] };

export type UserFormState =
  | { status: "idle" }
  | { status: "error"; message: string }
  /**
   * Mot de passe initial : renvoyé une seule fois, jamais enregistré en clair.
   * `access` : restaurants du compte en clair, seulement s'il est limité (T15c3).
   */
  | { status: "created"; email: string; name: string; initialPassword: string; access?: string };

/** Invitation par e-mail (T107b1) : ni lien ni jeton dans la réponse. */
export type InviteFormState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "invited"; email: string; name: string; access?: string };

/**
 * Changement d'adresse e-mail d'un compte (T151b). Réussite : de quoi écrire le
 * message (aucun mot de passe, aucun lien). `field` : champ à relier au refus.
 */
export type EmailChangeFormState =
  | { status: "idle" }
  | { status: "error"; message: string; field: "email" | "password" }
  | {
      status: "changed";
      userId: string;
      name: string;
      email: string;
      /** Compte encore désactivé (le changement est permis, il le reste). */
      active: boolean;
      /** Présent seulement si le client du compte est désactivé (lu en base, jamais du formulaire). */
      clientDeactivated?: true;
      /** Son propre compte : la session de la demande reste ouverte. */
      own: boolean;
      /** Invitation encore valable : une nouvelle est partie (ou attend) vers la nouvelle adresse. */
      invitation: { emailSending: boolean } | null;
      /** Pas de mot de passe et invitation plus valable : il faut renvoyer une invitation. */
      needsInvitation: boolean;
      /** Présent seulement si `needsInvitation` et le compte n'a jamais eu d'invitation (T201). */
      neverInvited?: true;
      notices: "queued" | "emailOff";
    };

/** Renvoi d'une invitation (T107b1). */
export type ResendFormState = { status: "idle" } | { status: "error"; message: string } | { status: "resent"; message: string };

/** Équipe Tevee hors de l'espace d'un client, sinon 404 (ou /connexion). */
async function globalAdminSession() {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin" || session.actingAs) notFound();
  return session;
}

/** Langue de l'admin connecté (celle de son compte). */
function localeOf(session: { user: { locale?: Locale | null } }): Locale {
  return session.user.locale ?? DEFAULT_LOCALE;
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

type NotFoundKey =
  | "admin.action.screenNotFound"
  | "admin.action.userNotFound"
  | "admin.action.clientNotFound"
  | "admin.action.restaurantNotFound";
const SCREEN_NOT_FOUND: NotFoundKey = "admin.action.screenNotFound";
const USER_NOT_FOUND: NotFoundKey = "admin.action.userNotFound";
const CLIENT_NOT_FOUND: NotFoundKey = "admin.action.clientNotFound";
const RESTAURANT_NOT_FOUND: NotFoundKey = "admin.action.restaurantNotFound";

/** Erreurs prévues → message lisible dans la langue de l'admin ; les autres : page d'erreur, sans donnée au journal (T83b). */
function failure(action: string, error: unknown, notFound: NotFoundKey, locale: Locale): AdminFormState {
  if (error instanceof NotFoundError) {
    // T157 : refus avec son propre message (« Aucune invitation pour ce compte »), traduit.
    if (error.messageRef) return { status: "error", message: localizedErrorMessage(locale, error) };
    const key = error.what === "client" ? CLIENT_NOT_FOUND : error.what === "restaurant" ? RESTAURANT_NOT_FOUND : notFound;
    return { status: "error", message: translateAdmin(locale, key) };
  }
  if (error instanceof ScreenInCampaignsError) {
    // T108a : un lien par campagne nommée, vers la fiche de son client (d'où « Ouvrir l'espace »).
    // T197 : puis les campagnes d'un autre client, avec le nom de ce client.
    const clientPage = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;
    const links = [
      ...error.campaigns.map((c) => ({
        id: c.id,
        href: clientPage(c.clientId),
        label: translateAdmin(locale, "admin.error.screenInCampaigns.link", { name: c.name }),
      })),
      ...error.otherClientCampaigns.map((c) => ({
        id: c.id,
        href: clientPage(c.clientId),
        label: translateAdmin(locale, "admin.error.screenInOtherClientCampaigns.link", { name: c.name, client: c.clientName }),
      })),
    ];
    return { status: "error", message: localizedErrorMessage(locale, error), links };
  }
  if (error instanceof ValidationError || error instanceof AccessDeniedError) {
    return { status: "error", message: localizedErrorMessage(locale, error) };
  }
  throw actionFailure(action, error);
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
  if (clientId === "") return { status: "error", message: translateAdmin(localeOf(session), "admin.action.chooseClient") };
  try {
    await assignScreen(session.ctx, screenId, clientId, text(formData, "nom"), {
      expected: expectation(formData),
      ...(restaurantId !== undefined ? { restaurantId } : {}),
    });
  } catch (error) {
    return failure("Attribution d'un écran", error, SCREEN_NOT_FOUND, localeOf(session));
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
    return failure("Retrait d'un écran", error, SCREEN_NOT_FOUND, localeOf(session));
  }
  redirect(`${screenPage(screenId)}?demande=retrait`);
}

/**
 * T108b : supprimer un écran sans client (confirmation demandée par
 * l'interface). Crée la tâche de suppression ; la page de l'écran en suit
 * l'avancement, puis l'écran disparaît.
 */
export async function supprimerEcran(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  const screenId = text(formData, "screenId");
  try {
    await getDataAccess().screens.requestDeletion(session.ctx, screenId);
  } catch (error) {
    return failure("Suppression d'un écran", error, SCREEN_NOT_FOUND, localeOf(session));
  }
  redirect(`${screenPage(screenId)}?demande=suppression`);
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
    return failure("Relance d'une préparation", error, SCREEN_NOT_FOUND, localeOf(session));
  }
  redirect(`${screenPage(screenId)}?demande=relance`);
}

/**
 * « Revérifier » un écran (T13b) : crée une tâche `reconcile` que le worker
 * exécute (lecture seule dans Xibo). Une vérification déjà demandée ou en
 * cours pour cet écran n'est pas dupliquée (double clic). Le résultat
 * s'affiche sur la page « Écarts avec Xibo » quand la tâche est finie.
 */
export async function reverifierEcran(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  try {
    await getDataAccess().jobs.requestReconcile(session.ctx, text(formData, "screenId"));
  } catch (error) {
    return failure("Vérification d'un écran", error, SCREEN_NOT_FOUND, localeOf(session));
  }
  revalidatePath("/admin/ecarts");
  return { status: "idle" };
}

/** Créer un client (nom, ville facultative). */
export async function creerClient(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  const session = await globalAdminSession();
  let id: string;
  try {
    id = (await createClient(session.ctx, { name: formData.get("nom"), city: formData.get("ville") })).id;
  } catch (error) {
    return failure("Création d'un client", error, CLIENT_NOT_FOUND, localeOf(session));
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
    throw actionFailure(active ? "Réactivation d'un client" : "Désactivation d'un client", error);
  }
  redirect(`/admin/clients/${encodeURIComponent(clientId)}?client=${active ? "reactive" : "desactive"}`);
}

export async function desactiverClient(formData: FormData): Promise<void> {
  await changeClientState(formData, false);
}

export async function reactiverClient(formData: FormData): Promise<void> {
  await changeClientState(formData, true);
}

/** Réponse de « Relancer l'arrêt » → paramètre de la fiche du client (message traduit par la page). */
const STOP_RETRY_REDIRECT: Record<ClientStopRetry["status"], string> = {
  requested: "client=arret-relance",
  clientActive: "erreur=arret-client-actif",
  running: "erreur=arret-en-cours",
  notNeeded: "erreur=arret-inutile",
  nothingLeft: "erreur=arret-rien-a-arreter",
  screenElsewhere: "erreur=arret-ecran-ailleurs",
};

/**
 * T33 : « Relancer l'arrêt » d'un client désactivé dont l'arrêt est incomplet.
 * Les tâches de retrait sont redemandées ; le client reste désactivé. Refus
 * clair (rien demandé) si le client a été réactivé entre-temps, si l'arrêt est
 * déjà en cours (double clic), s'il est complet, s'il ne reste plus rien à
 * arrêter (plus d'écran, de campagne ni de diffusion express), ou si un écran
 * qui n'est plus au client n'a pas été nettoyé dans Xibo (sa page d'abord).
 */
export async function relancerArret(formData: FormData): Promise<void> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  let result: ClientStopRetry;
  try {
    result = await retryClientStop(session.ctx, clientId);
  } catch (error) {
    if (error instanceof NotFoundError) redirect("/admin/clients?erreur=client-introuvable");
    if (error instanceof ValidationError || error instanceof AccessDeniedError) redirect("/admin/clients?erreur=refuse");
    throw actionFailure("Relance de l'arrêt d'un client", error);
  }
  redirect(`/admin/clients/${encodeURIComponent(clientId)}?${STOP_RETRY_REDIRECT[result.status]}`);
}

/**
 * Créer un utilisateur pour un client. Le mot de passe initial est généré,
 * haché par better-auth, et renvoyé UNE fois dans la réponse (jamais dans
 * l'adresse, ni dans un journal, ni dans l'audit).
 */
export async function creerUtilisateur(_prev: UserFormState, formData: FormData): Promise<UserFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  const clientId = text(formData, "clientId");
  // Gérant (T15c3) : « Seulement ces restaurants » → compte limité dès sa création
  // (même transaction). Sans choix (client à un seul restaurant) : accès à tout.
  const access = restaurantChoice(formData, { optional: true });
  if (access === "invalid") return { status: "error", message: translateAdmin(locale, "admin.action.chooseAccess") };
  if (access.limited && access.restaurantIds.length === 0) {
    return { status: "error", message: translateAdmin(locale, "admin.error.checkRestaurant") };
  }
  try {
    // Noms des restaurants lus AVANT la création : une fois le compte créé, plus
    // rien ne peut échouer avant de rendre le mot de passe (affiché une seule fois).
    const label = access.limited
      ? await accessLabelFor(session.ctx, clientId, true, access.restaurantIds, locale)
      : undefined;
    const { user, initialPassword } = await getAuthService().createClientUser(session.ctx, {
      clientId,
      email: formData.get("email"),
      name: formData.get("nom"),
      ...(access.limited ? { restaurantIds: access.restaurantIds } : {}),
    });
    revalidatePath(clientPage(clientId));
    const created = { status: "created" as const, email: user.email, name: user.name, initialPassword };
    return label === undefined ? created : { ...created, access: label };
  } catch (error) {
    return failure("Création d'un compte", error, CLIENT_NOT_FOUND, locale);
  }
}

/**
 * Inviter un utilisateur par e-mail (T107b1) : mêmes champs et mêmes règles
 * que `creerUtilisateur`, mais le compte est créé sans mot de passe et le
 * worker envoie le lien. SMTP non réglé : refus clair, rien n'est créé.
 */
export async function inviterUtilisateur(_prev: InviteFormState, formData: FormData): Promise<InviteFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  const clientId = text(formData, "clientId");
  const access = restaurantChoice(formData, { optional: true });
  if (access === "invalid") return { status: "error", message: translateAdmin(locale, "admin.action.chooseAccess") };
  if (access.limited && access.restaurantIds.length === 0) {
    return { status: "error", message: translateAdmin(locale, "admin.error.checkRestaurant") };
  }
  try {
    const label = access.limited
      ? await accessLabelFor(session.ctx, clientId, true, access.restaurantIds, locale)
      : undefined;
    const { user } = await getInvitationService().createInvitation(session.ctx, {
      clientId,
      email: formData.get("email"),
      name: formData.get("nom"),
      ...(access.limited ? { restaurantIds: access.restaurantIds } : {}),
    });
    revalidatePath(clientPage(clientId));
    const invited = { status: "invited" as const, email: user.email, name: user.name };
    return label === undefined ? invited : { ...invited, access: label };
  } catch (error) {
    return failure("Invitation d'un compte", error, CLIENT_NOT_FOUND, locale);
  }
}

/**
 * « Renvoyer l'invitation » (T107b1) : nouveau lien, l'ancien ne marche plus ;
 * refusé si l'invitation a déjà été acceptée.
 */
export async function renvoyerInvitation(_prev: ResendFormState, formData: FormData): Promise<ResendFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  const clientId = text(formData, "clientId");
  try {
    await getInvitationService().resendInvitation(session.ctx, { clientId, userId: text(formData, "userId") });
    revalidatePath(clientPage(clientId));
    return { status: "resent", message: translateAdmin(locale, "admin.invitation.resent") };
  } catch (error) {
    const failed = failure("Renvoi d'une invitation", error, USER_NOT_FOUND, locale);
    return { status: "error", message: failed.status === "error" ? failed.message : "" };
  }
}

/**
 * Mot de passe perdu (T52) : nouveau mot de passe initial pour un utilisateur
 * actif du client de la page. Renvoyé UNE fois dans la réponse, comme à la
 * création ; l'ancien ne marche plus, ses sessions sont fermées.
 */
export async function renouvelerMotDePasse(_prev: UserFormState, formData: FormData): Promise<UserFormState> {
  const session = await globalAdminSession();
  const clientId = text(formData, "clientId");
  try {
    const { user, initialPassword } = await getAuthService().resetClientUserPassword(session.ctx, {
      clientId,
      userId: text(formData, "userId"),
    });
    // T111 : les invitations ouvertes du compte sont fermées (« annulée », plus de
    // « Renvoyer ») : la fiche du client est rafraîchie.
    revalidatePath(clientPage(clientId));
    return { status: "created", email: user.email, name: user.name, initialPassword };
  } catch (error) {
    return failure("Nouveau mot de passe d'un compte", error, USER_NOT_FOUND, localeOf(session));
  }
}

/** Refus du mot de passe actuel (son propre compte) : relié au champ du mot de passe. */
const PASSWORD_ERRORS: ReadonlySet<string> = new Set([
  "admin.error.emailChangePasswordMissing",
  "admin.error.emailChangePasswordWrong",
  "admin.error.emailChangeTooManyAttempts",
]);

/**
 * « Modifier l'adresse e-mail » (T151b) : fiche d'un client (ses comptes) et
 * « Mon compte » (son propre compte, avec le mot de passe actuel). Seul
 * l'identifiant du compte vient du formulaire : le moteur (T151a) revérifie
 * tout (admin hors espace, compte existant, adresse, mot de passe actuel
 * quand c'est le sien). La session de la demande reste ouverte si c'est son
 * propre compte ; celles des autres comptes sont fermées.
 */
export async function modifierAdresseEmail(_prev: EmailChangeFormState, formData: FormData): Promise<EmailChangeFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  try {
    const result = await getEmailChangeService().changeEmail(session.ctx, {
      userId: text(formData, "userId"),
      email: formData.get("email"),
      currentPassword: formData.get("motDePasseActuel"),
      sessionId: session.sessionId,
    });
    if (result.user.clientId === null) {
      // Compte de l'équipe Tevee : « Mon compte » (/admin) et la page « Équipe Tevee » (T152b).
      revalidatePath("/admin");
      revalidatePath("/admin/equipe");
    } else revalidatePath(clientPage(result.user.clientId));
    return {
      status: "changed",
      userId: result.user.id,
      name: result.user.name,
      email: result.user.email,
      active: result.user.active,
      ...(result.clientActive ? {} : { clientDeactivated: true as const }),
      own: result.user.id === session.user.id,
      invitation: result.invitation === null ? null : { emailSending: result.invitation.emailSending },
      needsInvitation: result.needsInvitation,
      ...(result.neverInvited ? { neverInvited: true as const } : {}),
      notices: result.notices,
    };
  } catch (error) {
    const failed = failure("Changement d'adresse e-mail", error, USER_NOT_FOUND, locale);
    const key = error instanceof ValidationError ? error.messageRef?.key : undefined;
    return {
      status: "error",
      message: failed.status === "error" ? failed.message : "",
      field: key !== undefined && PASSWORD_ERRORS.has(key) ? "password" : "email",
    };
  }
}

/**
 * Choix « Accès à tous les restaurants » / « Seulement ces restaurants » d'un
 * formulaire (`acces` = `tous` | `limite`, cases `restaurantIds`). Les cases
 * sont ignorées pour « tous ». `optional` : champ absent = tous (formulaire
 * de création d'un client à un seul restaurant).
 */
function restaurantChoice(
  formData: FormData,
  { optional = false }: { optional?: boolean } = {},
): { limited: boolean; restaurantIds: string[] } | "invalid" {
  const value = formData.get("acces");
  if (value === null && optional) return { limited: false, restaurantIds: [] };
  if (value === "tous") return { limited: false, restaurantIds: [] };
  if (value !== "limite") return "invalid";
  const ids = formData.getAll("restaurantIds").filter((v): v is string => typeof v === "string" && v !== "");
  return { limited: true, restaurantIds: [...new Set(ids)] };
}

/** Accès en clair, avec les noms des restaurants du client lus par la garde. */
async function accessLabelFor(
  ctx: AccessContext,
  clientId: string,
  limited: boolean,
  restaurantIds: readonly string[],
  locale: Locale,
): Promise<string> {
  const list = await getDataAccess().restaurants.list(ctx, { clientId });
  return restaurantAccessLabel(limited, restaurantIds, new Map(list.map((r) => [r.id, r.name])), { locale });
}

/**
 * Régler les restaurants d'un compte client (T15c3) : « Accès à tous les
 * restaurants » ou « Seulement ces restaurants » + cases. Le compte doit être
 * celui du client de la page (sinon introuvable) ; chaque restaurant doit être
 * de ce client (vérifié par la garde, sinon introuvable et rien ne change).
 */
export async function reglerRestaurantsUtilisateur(
  _prev: RestaurantFormState,
  formData: FormData,
): Promise<RestaurantFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  const clientId = text(formData, "clientId");
  const access = restaurantChoice(formData);
  if (access === "invalid") return { status: "error", message: translateAdmin(locale, "admin.action.chooseAccess") };
  if (access.limited && access.restaurantIds.length === 0) {
    return { status: "error", message: translateAdmin(locale, "admin.error.checkRestaurant") };
  }
  const data = getDataAccess();
  try {
    const target = await data.users.get(session.ctx, text(formData, "userId"));
    // Compte d'un autre client que celui de la page (identifiant forgé) : introuvable.
    if (target.clientId === null || target.clientId !== clientId) throw new NotFoundError("utilisateur");
    const { user, restaurantIds } = await data.users.setRestaurantAccess(session.ctx, target.id, access);
    revalidatePath(clientPage(clientId));
    const list = await data.restaurants.list(session.ctx, { clientId });
    // Client à un seul restaurant : le mot « restaurant » n'apparaît pas (T15b2).
    const label =
      list.length < 2 && !user.limitedToRestaurants
        ? translateAdmin(locale, "admin.access.sentence.full")
        : restaurantAccessSentence(user.limitedToRestaurants, restaurantIds, new Map(list.map((r) => [r.id, r.name])), {
            singleRestaurant: list.length < 2,
            locale,
          });
    return { status: "ok", message: translateAdmin(locale, "admin.action.accessSaved", { name: user.name, label }) };
  } catch (error) {
    // Compte introuvable → USER_NOT_FOUND ; restaurant d'un autre client → RESTAURANT_NOT_FOUND.
    return failure("Réglage des restaurants d'un compte", error, USER_NOT_FOUND, locale);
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
    throw actionFailure(active ? "Réactivation d'un compte" : "Désactivation d'un compte", error);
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
function restaurantFailure(
  action: string,
  error: unknown,
  locale: Locale,
  values?: { nom?: string; fermeture?: string; ouvert24h?: boolean },
): RestaurantFormState {
  const result = failure(action, error, RESTAURANT_NOT_FOUND, locale);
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
    return { status: "ok", message: translateAdmin(localeOf(session), "admin.action.restaurantAdded", { name: restaurant.name }) };
  } catch (error) {
    return restaurantFailure("Création d'un restaurant", error, localeOf(session), { nom });
  }
}

/** Renommer un restaurant et régler son heure de fermeture (vide : pas indiquée) ou « Ouvert 24 h/24 » (T15d). */
export async function modifierRestaurant(_prev: RestaurantFormState, formData: FormData): Promise<RestaurantFormState> {
  const session = await globalAdminSession();
  const nom = text(formData, "nom");
  // Bouton « Effacer l'heure » : heure de fermeture vidée (pas indiquée).
  const fermeture = text(formData, "effacer") === "1" ? "" : text(formData, "fermeture");
  // Case « Ouvert 24 h/24 » : cochée → l'heure est ignorée (gardée en base).
  const ouvert24h = text(formData, "ouvert24h") === "1";
  try {
    const restaurant = await saveRestaurantSettings(session.ctx, text(formData, "restaurantId"), {
      name: nom,
      closingTime: fermeture,
      openAllDay: ouvert24h,
    });
    revalidatePath(clientPage(restaurant.clientId));
    return { status: "ok", message: translateAdmin(localeOf(session), "admin.action.restaurantSaved", { name: restaurant.name }) };
  } catch (error) {
    return restaurantFailure("Réglage d'un restaurant", error, localeOf(session), { nom, fermeture, ouvert24h });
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
    return {
      status: "ok",
      message: translateAdmin(localeOf(session), "admin.action.screenMoved", {
        screen: screen.name,
        restaurant: restaurant.name,
      }),
    };
  } catch (error) {
    if (error instanceof NotFoundError && error.what !== "restaurant") {
      return { status: "error", message: translateAdmin(localeOf(session), SCREEN_NOT_FOUND) };
    }
    return restaurantFailure("Changement de restaurant d'un écran", error, localeOf(session));
  }
}
