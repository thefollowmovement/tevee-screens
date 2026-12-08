// Gestion des clients et de leurs utilisateurs par l'équipe Tevee (hors de
// l'espace d'un client). Tout passe par la garde (dépôts gardés), qui trace
// chaque action dans le journal d'audit.
import "server-only";
import type { AdminKey } from "@/i18n/admin";
import {
  getDataAccess,
  NotFoundError,
  requireGlobalAdmin,
  ValidationError,
  type AccessContext,
  type Client,
  type ClientStopRetry,
  type DataAccess,
  type User,
} from "@/server/auth";
import { hasForbiddenCharacters } from "@/server/text";

export const CLIENT_NAME_MAX_LENGTH = 100;
export const CLIENT_CITY_MAX_LENGTH = 100;

/** Refus d'un champ, par code (T16c1) : obligatoire, trop long, caractères invalides. */
interface FieldErrors {
  required: AdminKey | null;
  length: AdminKey;
  invalid: AdminKey;
}
const FIELD_ERRORS: Record<"clientName" | "city", FieldErrors> = {
  clientName: {
    required: "admin.error.clientNameRequired",
    length: "admin.error.clientNameLength",
    invalid: "admin.error.clientNameInvalid",
  },
  city: { required: null, length: "admin.error.cityLength", invalid: "admin.error.cityInvalid" },
};

/** Texte libre d'un formulaire : espaces retirés, caractères de contrôle refusés. */
function cleanText(value: unknown, max: number, field: keyof typeof FIELD_ERRORS): string | null {
  const errors = FIELD_ERRORS[field];
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") {
    if (errors.required) throw new ValidationError({ key: errors.required });
    return null;
  }
  if (text.length > max) throw new ValidationError({ key: errors.length, params: { max } });
  if (hasForbiddenCharacters(text)) throw new ValidationError({ key: errors.invalid });
  return text;
}

/** Crée un client (actif). */
export async function createClient(
  ctx: AccessContext,
  input: { name: unknown; city: unknown },
  options: { data?: DataAccess } = {},
): Promise<Client> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const name = cleanText(input.name, CLIENT_NAME_MAX_LENGTH, "clientName")!;
  const city = cleanText(input.city, CLIENT_CITY_MAX_LENGTH, "city");
  return data.clients.create(ctx, { name, city });
}

/**
 * Désactive ou réactive un client. Désactivé : ses utilisateurs ne peuvent
 * plus se connecter (sessions refusées à la requête suivante), il disparaît
 * de la liste d'attribution, et un admin dans son espace en est sorti.
 * T32 : tout s'arrête aussi sur ses écrans (liste habituelle, campagnes,
 * diffusion express), par des tâches demandées dans la même transaction ; à
 * la réactivation, sa liste et ses campagnes actives non terminées reviennent.
 */
export async function setClientActive(
  ctx: AccessContext,
  clientId: unknown,
  active: boolean,
  options: { data?: DataAccess; now?: Date } = {},
): Promise<Client> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  if (typeof clientId !== "string") throw new NotFoundError("client");
  return (await data.clients.setActive(ctx, clientId, active, options.now ?? new Date())).client;
}

/**
 * T33 : « Relancer l'arrêt » — client désactivé dont l'arrêt est incomplet
 * (panne de Xibo pendant le retrait) : les mêmes tâches de retrait sont
 * redemandées, le client reste désactivé. Refus sans rien demander si le
 * client est actif, si l'arrêt est en cours, s'il est complet, s'il ne
 * reste plus rien à arrêter, ou si un écran qui n'est plus au client n'a pas
 * été nettoyé dans Xibo.
 */
export async function retryClientStop(
  ctx: AccessContext,
  clientId: unknown,
  options: { data?: DataAccess; now?: Date } = {},
): Promise<ClientStopRetry> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  if (typeof clientId !== "string") throw new NotFoundError("client");
  return data.clients.retryStop(ctx, clientId, options.now ?? new Date());
}

/**
 * Désactive ou réactive un utilisateur CLIENT (jamais un compte de l'équipe
 * Tevee par cette voie). Désactivé : connexion refusée et sessions ouvertes
 * refusées (et supprimées) à la requête suivante.
 */
export async function setClientUserActive(
  ctx: AccessContext,
  userId: unknown,
  active: boolean,
  options: { data?: DataAccess } = {},
): Promise<User> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  if (typeof userId !== "string") throw new NotFoundError("utilisateur");
  const user = await data.users.get(ctx, userId);
  if (user.role !== "client") throw new NotFoundError("utilisateur");
  return data.users.update(ctx, user.id, { active });
}
