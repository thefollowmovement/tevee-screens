"use server";
// Actions de la page « Équipe Tevee » (T152b) : inviter un membre, le créer
// avec un mot de passe initial, renvoyer son invitation, le désactiver ou le
// réactiver. Le moteur (T152a, `getTeamService()`) revérifie tout (admin hors
// de l'espace d'un client, soi-même, dernier compte actif, envoi d'e-mails).
//
// Accès (vérifié ici AVANT de lire le formulaire, puis par le moteur) :
// non connecté → /connexion ; client ou admin dans l'espace d'un client → 404.
// Messages rendus dans la langue de l'admin connecté. Jamais de lien
// d'invitation ni de jeton dans une réponse ; le mot de passe initial n'est
// renvoyé qu'une fois, à la création.
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { AccessDeniedError, isIdentifier, localizedErrorMessage, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, getTeamService } from "@/server/auth/next";
import { actionFailure } from "../../action-failure";

// Pas d'export : un fichier "use server" n'exporte que des fonctions asynchrones.
const TEAM_PAGE = "/admin/equipe";

/** Réponse du formulaire « Ajouter un membre de l'équipe ». */
export type TeamMemberFormState =
  | { status: "idle" }
  | { status: "error"; message: string }
  /** Invitation enregistrée : l'e-mail part par le worker (jamais « parti » ici). */
  | { status: "invited"; name: string; email: string }
  /** Compte créé avec un mot de passe initial, montré une seule fois. */
  | { status: "created"; name: string; email: string; initialPassword: string };

export type TeamResendState = { status: "idle" } | { status: "error"; message: string } | { status: "resent"; message: string };

async function globalAdminSession() {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (session.user.role !== "admin" || session.actingAs) notFound();
  return session;
}

function localeOf(session: { user: { locale?: Locale | null } }): Locale {
  return session.user.locale ?? DEFAULT_LOCALE;
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/** Refus du moteur en clair ; une erreur imprévue est relancée sans donnée. */
function refusal(action: string, error: unknown, locale: Locale): { status: "error"; message: string } {
  if (error instanceof NotFoundError) {
    // T157 : refus avec son propre message (« Aucune invitation pour ce compte »), traduit.
    if (error.messageRef) return { status: "error", message: localizedErrorMessage(locale, error) };
    return { status: "error", message: translateAdmin(locale, "admin.team.notFound") };
  }
  if (error instanceof ValidationError || error instanceof AccessDeniedError) {
    return { status: "error", message: localizedErrorMessage(locale, error) };
  }
  throw actionFailure(action, error);
}

function newMember(formData: FormData) {
  const langue = text(formData, "langue");
  return { name: formData.get("nom"), email: formData.get("email"), locale: isLocale(langue) ? langue : undefined };
}

/** « Envoyer l'invitation » : compte sans mot de passe, e-mail mis en file pour le worker. */
export async function inviterMembre(_prev: TeamMemberFormState, formData: FormData): Promise<TeamMemberFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  try {
    const { user } = await getTeamService().inviteMember(session.ctx, newMember(formData));
    revalidatePath(TEAM_PAGE);
    return { status: "invited", name: user.name, email: user.email };
  } catch (error) {
    return refusal("Invitation d'un membre de l'équipe", error, locale);
  }
}

/** « Créer avec un mot de passe initial » (envoi d'e-mails non réglé, ou personne sans boîte). */
export async function creerMembre(_prev: TeamMemberFormState, formData: FormData): Promise<TeamMemberFormState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  try {
    const { user, initialPassword } = await getTeamService().createMemberWithInitialPassword(session.ctx, newMember(formData));
    revalidatePath(TEAM_PAGE);
    return { status: "created", name: user.name, email: user.email, initialPassword };
  } catch (error) {
    return refusal("Création d'un membre de l'équipe", error, locale);
  }
}

/** « Renvoyer l'invitation » d'un membre qui n'a pas encore choisi son mot de passe. */
export async function renvoyerInvitationMembre(_prev: TeamResendState, formData: FormData): Promise<TeamResendState> {
  const session = await globalAdminSession();
  const locale = localeOf(session);
  try {
    await getTeamService().resendInvitation(session.ctx, { userId: text(formData, "userId") });
    revalidatePath(TEAM_PAGE);
    return { status: "resent", message: translateAdmin(locale, "admin.invitation.resent") };
  } catch (error) {
    return refusal("Renvoi de l'invitation d'un membre de l'équipe", error, locale);
  }
}

/** Code du résultat dans l'adresse de la page (lu par la page, jamais de texte libre). */
function refusalCode(error: unknown): string {
  if (error instanceof NotFoundError) return "introuvable";
  if (error instanceof ValidationError) {
    const key = error.messageRef?.key;
    if (key === "admin.error.teamSelfDeactivate") return "soi-meme";
    if (key === "admin.error.teamLastActiveAdmin") return "dernier";
  }
  return "refuse";
}

async function changeMemberState(formData: FormData, active: boolean): Promise<void> {
  const session = await globalAdminSession();
  const userId = text(formData, "userId");
  // `compte=` seulement pour un identifiant possible (même règle que la garde) :
  // jamais un texte reçu tel quel (vide, démesuré, caractère de contrôle) dans l'adresse.
  const back = (query: string) => (isIdentifier(userId) ? `${TEAM_PAGE}?${query}&compte=${encodeURIComponent(userId)}` : `${TEAM_PAGE}?${query}`);
  let changed: boolean;
  try {
    const service = getTeamService();
    changed = active
      ? (await service.reactivateMember(session.ctx, { userId })).changed
      : (await service.deactivateMember(session.ctx, { userId })).changed;
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ValidationError || error instanceof AccessDeniedError) {
      redirect(back(`erreur=${refusalCode(error)}`));
    }
    throw actionFailure(active ? "Réactivation d'un membre de l'équipe" : "Désactivation d'un membre de l'équipe", error);
  }
  revalidatePath(TEAM_PAGE);
  const result = active ? (changed ? "reactive" : "deja-actif") : changed ? "desactive" : "deja-desactive";
  redirect(back(`resultat=${result}`));
}

export async function desactiverMembre(formData: FormData): Promise<void> {
  await changeMemberState(formData, false);
}

export async function reactiverMembre(formData: FormData): Promise<void> {
  await changeMemberState(formData, true);
}
