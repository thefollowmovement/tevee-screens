// Données des pages de l'équipe Tevee (vue d'ensemble, clients, écrans), lues
// via la garde d'accès. Réservé à l'admin global (hors de l'espace d'un
// client) : vérifié ici avant toute lecture, puis par chaque dépôt.
import "server-only";
import type { Locale } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import {
  getDataAccess,
  requireGlobalAdmin,
  type AccessContext,
  type Client,
  type DataAccess,
  type Job,
  type RestaurantWithScreenCount,
  type Screen,
  type User,
} from "@/server/auth";
import { formatLastContact } from "@/server/screens/format";
import { SERVICE_DOWN_AFTER_MS, serviceStatus, type Heartbeat, type ServiceStatus } from "@/server/health/rules";
import { offlineThresholdMinutes } from "@/server/screens/overview";
import { computeScreenState, type ScreenDisplayState } from "@/server/screens/status";
import { adminDateTime, adminScreenName } from "./format";
import { prepareJobView, type PrepareJobView } from "./prepare-status";

export interface AdminScreenView {
  id: string;
  name: string;
  xiboDisplayId: number;
  clientId: string | null;
  clientName: string | null;
  /** Restaurant du client où l'écran est rangé (null : non attribué). */
  restaurantId: string | null;
  state: ScreenDisplayState;
  stateLabel: string;
  /** « il y a 3 min », « jamais ». */
  lastContact: string;
  /** Dernier contact en heure de Paris (« 24/11/2026 09:12 ») et instant exact, ou null. */
  lastSeenAt: string | null;
  lastSeenAtIso: string | null;
  /** Dernière tâche de préparation / retrait de l'écran. */
  latestJob: PrepareJobView | null;
  /** Identifiant de cette tâche (renvoyé par les formulaires : anti double clic). */
  latestJobId: string | null;
}

export interface AdminClientRow {
  id: string;
  name: string;
  city: string | null;
  userCount: number;
  screenCount: number;
  offlineCount: number;
  missingCount: number;
  /** Écrans d'état inconnu (T65 : worker ou Xibo muet, ou de retour à peine). */
  unknownCount: number;
  /** Publication la plus récente parmi ses écrans (`screens.published_at`), ou null. */
  lastPublishedAt: Date | null;
  /** Qui l'a demandée (T67) ; null : compte supprimé, ou publication d'avant T67. */
  lastPublishedBy: { name: string; team: boolean } | null;
}

export interface AdminOverview {
  /** Le worker et Xibo vont-ils bien (seuil de 10 minutes, T65) ? */
  service: ServiceStatus;
  /**
   * Faux dès qu'un écran géré est d'état inconnu (panne, ou reprise en cours) :
   * les compteurs « en ligne » et « hors ligne » seraient incomplets.
   */
  statesKnown: boolean;
  kpis: {
    activeClients: number;
    managedScreens: number;
    onlineUpToDate: number;
    offline: number;
    unassigned: number;
  };
  /** Clients actifs (tableau de la vue d'ensemble). */
  clients: AdminClientRow[];
  /** Écrans connus de Xibo et attribués à personne (T108b : avec l'état de leur suppression). */
  unassigned: AdminUnassignedScreen[];
  /** Écrans dont la dernière préparation est en cours ou en échec. */
  preparations: AdminScreenView[];
  /** Clients proposés dans la liste « Attribuer à » (actifs seulement), avec leurs restaurants. */
  assignableClients: AssignableClient[];
}

/**
 * T108b : écran sans client de la vue d'ensemble. `deletion` : null s'il n'est
 * pas à supprimer ; « active » si la dernière tâche de suppression est à faire,
 * en cours ou en attente ; « failed » sinon (suppression marquée mais pas
 * terminée : à relancer depuis la page de l'écran). « failed » couvre aussi un
 * écran marqué à supprimer sans aucune tâche de suppression, ou dont la
 * dernière tâche de suppression est annulée ou remplacée (T149), ou réussie
 * alors que l'écran est encore marqué (ne devrait pas arriver : une tâche de
 * suppression réussie a retiré la ligne de l'écran).
 */
export type AdminUnassignedScreen = AdminScreenView & { deletion: "active" | "failed" | null };

/** Une tâche de suppression encore à faire, en cours ou en attente. */
function deletionActive(job: Job | undefined): boolean {
  return job !== undefined && ["pending", "running", "waiting"].includes(job.status);
}

/** Un client proposé à l'attribution d'un écran, avec ses restaurants (triés par nom). */
export interface AssignableClient {
  id: string;
  name: string;
  restaurants: { id: string; name: string }[];
}

interface LoadOptions {
  data?: DataAccess;
  offlineAfterMinutes?: number;
  /** Langue des textes (état, dernier contact, préparation) ; français par défaut (T16c1). */
  locale?: Locale;
}

/** État d'un écran pour l'équipe Tevee (« Introuvable dans Xibo » : elle peut lire le mot Xibo). */
function stateLabel(state: ScreenDisplayState, locale: Locale): string {
  return translateAdmin(locale, `admin.screenState.${state}`);
}

function toView(
  screen: Screen,
  clients: readonly Pick<Client, "id" | "name" | "active">[],
  latest: Map<string, Job>,
  now: Date,
  threshold: number,
  heartbeat: Heartbeat | null,
  locale: Locale,
): AdminScreenView {
  const clientNames = new Map(clients.map((c) => [c.id, c.name]));
  // T32 : une tâche pas encore passée sur l'écran d'un client désactivé fera un arrêt.
  const owner = screen.clientId ? clients.find((c) => c.id === screen.clientId) : undefined;
  const state = computeScreenState(screen, now, threshold, heartbeat);
  const job = latest.get(screen.id);
  return {
    id: screen.id,
    // Nom neutre d'un écran retiré traduit à l'affichage ; nom saisi jamais traduit.
    name: adminScreenName(locale, screen),
    xiboDisplayId: screen.xiboDisplayId,
    clientId: screen.clientId,
    clientName: screen.clientId ? (clientNames.get(screen.clientId) ?? null) : null,
    restaurantId: screen.restaurantId,
    state,
    stateLabel: stateLabel(state, locale),
    lastContact: formatLastContact(screen.lastSeenAt, now, locale),
    lastSeenAt: screen.lastSeenAt ? adminDateTime(locale, screen.lastSeenAt) : null,
    lastSeenAtIso: screen.lastSeenAt ? screen.lastSeenAt.toISOString() : null,
    latestJob: job ? prepareJobView(job, locale, { clientActive: owner?.active }) : null,
    latestJobId: job?.id ?? null,
  };
}

async function latestPrepareJobs(data: DataAccess, ctx: AccessContext, screens: readonly Screen[]) {
  const rows = await data.jobs.latestPerScreen(
    ctx,
    "prepare_screen",
    screens.map((s) => s.id),
  );
  return new Map(rows.map((j) => [j.payload.screenId as string, j]));
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "fr");

/** Clients actifs triés par nom, chacun avec ses restaurants (lus via la garde). */
function assignable(clients: readonly Client[], restaurants: readonly RestaurantWithScreenCount[]): AssignableClient[] {
  return clients
    .filter((c) => c.active)
    .map((c) => ({
      id: c.id,
      name: c.name,
      restaurants: restaurants.filter((r) => r.clientId === c.id).map((r) => ({ id: r.id, name: r.name })),
    }))
    .sort(byName);
}

/** Vue d'ensemble (page /admin). */
export async function loadAdminOverview(ctx: AccessContext, now: Date, options: LoadOptions = {}): Promise<AdminOverview> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const [heartbeat, allClients, users, screens, allRestaurants] = await Promise.all([
    data.serviceHeartbeat.get(ctx),
    data.clients.list(ctx),
    data.users.list(ctx),
    data.screens.list(ctx),
    data.restaurants.list(ctx),
  ]);
  const latest = await latestPrepareJobs(data, ctx, screens);
  const views = screens.map((s) => toView(s, allClients, latest, now, threshold, heartbeat, options.locale ?? "fr"));
  const deleting = new Set(screens.filter((s) => s.clientId === null && s.deletingAt !== null).map((s) => s.id));
  const deletionJobs = new Map(
    (await data.jobs.latestPerScreen(ctx, "delete_screen", [...deleting])).map((j) => [String(j.payload.screenId), j]),
  );
  const active = allClients.filter((c) => c.active);
  const managed = views.filter((v) => v.clientId !== null);

  const clients = active.map((c): AdminClientRow => {
    const own = managed.filter((v) => v.clientId === c.id);
    const last = screens
      .filter((s) => s.clientId === c.id && s.publishedAt !== null)
      .reduce<Screen | null>((a, s) => (a === null || s.publishedAt! > a.publishedAt! ? s : a), null);
    const author = last?.publishedByUserId ? users.find((u) => u.id === last.publishedByUserId) : undefined;
    return {
      id: c.id,
      name: c.name,
      city: c.city,
      userCount: users.filter((u) => u.clientId === c.id && u.active).length,
      screenCount: own.length,
      offlineCount: own.filter((v) => v.state === "offline").length,
      missingCount: own.filter((v) => v.state === "missing").length,
      unknownCount: own.filter((v) => v.state === "unknown").length,
      lastPublishedAt: last?.publishedAt ?? null,
      lastPublishedBy: author ? { name: author.name, team: author.role === "admin" } : null,
    };
  });

  return {
    service: serviceStatus(heartbeat, now, SERVICE_DOWN_AFTER_MS),
    statesKnown: !managed.some((v) => v.state === "unknown"),
    kpis: {
      activeClients: active.length,
      managedScreens: managed.length,
      onlineUpToDate: managed.filter((v) => v.state === "online").length,
      offline: managed.filter((v) => v.state === "offline").length,
      unassigned: views.length - managed.length,
    },
    clients,
    unassigned: views
      .filter((v) => v.clientId === null)
      .map((v) => ({
        ...v,
        deletion: deleting.has(v.id) ? (deletionActive(deletionJobs.get(v.id)) ? "active" : "failed") : null,
      })),
    // T32 : un arrêt (client désactivé) n'est pas une préparation.
    preparations: views.filter(
      (v) => v.latestJob && v.latestJob.kind !== "suspend" && (v.latestJob.active || v.latestJob.state === "failed"),
    ),
    assignableClients: assignable(allClients, allRestaurants),
  };
}

export interface AdminClientDetail {
  client: Client;
  /** Utilisateurs du client (actifs et désactivés). */
  users: User[];
  screens: AdminScreenView[];
  /** Restaurants du client (triés par nom), avec le nombre d'écrans de chacun. */
  restaurants: RestaurantWithScreenCount[];
  /** Comptes limités (gérants, T15c3) : identifiant du compte → ses restaurants, triés par nom. */
  restaurantAccess: Map<string, string[]>;
  /** Comptes du client qui ont un mot de passe (T201 : aide du changement d'adresse). */
  usersWithPassword: Set<string>;
  /** Autres clients actifs (pour « Changer de client »). */
  otherClients: { id: string; name: string }[];
}

/** Page d'un client (/admin/clients/[id]). Client inconnu : NotFoundError. */
export async function loadAdminClient(
  ctx: AccessContext,
  clientId: string,
  now: Date,
  options: LoadOptions = {},
): Promise<AdminClientDetail> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const client = await data.clients.get(ctx, clientId);
  const [heartbeat, allClients, users, screens, restaurants, restaurantAccess, usersWithPassword] = await Promise.all([
    data.serviceHeartbeat.get(ctx),
    data.clients.list(ctx),
    data.users.list(ctx),
    data.screens.list(ctx),
    data.restaurants.list(ctx, { clientId: client.id }),
    data.users.restaurantAccessByUser(ctx, client.id),
    data.users.withPasswordOf(ctx, client.id),
  ]);
  const own = screens.filter((s) => s.clientId === client.id);
  const latest = await latestPrepareJobs(data, ctx, own);
  return {
    client,
    users: users.filter((u) => u.clientId === client.id && u.role === "client"),
    screens: own.map((s) => toView(s, allClients, latest, now, threshold, heartbeat, options.locale ?? "fr")),
    restaurants,
    restaurantAccess,
    usersWithPassword,
    otherClients: allClients
      .filter((c) => c.active && c.id !== client.id)
      .map((c) => ({ id: c.id, name: c.name }))
      .sort(byName),
  };
}

/** T108b : suppression de l'écran (page de l'écran). */
export interface AdminScreenDeletion {
  /** Vrai : l'écran est marqué « suppression en cours » (pas encore supprimé). */
  deleting: boolean;
  /** Dernière tâche de suppression encore active (à faire, en cours, en attente). */
  active: boolean;
  /** Message de la dernière tâche de suppression en échec, ou null. */
  error: string | null;
  /** Vrai si l'écran est marqué introuvable dans Xibo. */
  missingInXibo: boolean;
}

export interface AdminScreenDetail {
  screen: AdminScreenView;
  /** Clients actifs (attribution ou changement de client), avec leurs restaurants. */
  activeClients: AssignableClient[];
  deletion: AdminScreenDeletion;
}

/** Page d'un écran (/admin/ecrans/[id]). Écran inconnu : NotFoundError. */
export async function loadAdminScreen(
  ctx: AccessContext,
  screenId: string,
  now: Date,
  options: LoadOptions = {},
): Promise<AdminScreenDetail> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const threshold = options.offlineAfterMinutes ?? offlineThresholdMinutes();
  const screen = await data.screens.get(ctx, screenId);
  const [heartbeat, allClients, allRestaurants] = await Promise.all([
    data.serviceHeartbeat.get(ctx),
    data.clients.list(ctx),
    data.restaurants.list(ctx),
  ]);
  const latest = await latestPrepareJobs(data, ctx, [screen]);
  const [deletionJob] = await data.jobs.latestPerScreen(ctx, "delete_screen", [screen.id]);
  return {
    screen: toView(screen, allClients, latest, now, threshold, heartbeat, options.locale ?? "fr"),
    activeClients: assignable(allClients, allRestaurants),
    deletion: {
      deleting: screen.deletingAt !== null,
      active: deletionActive(deletionJob),
      error: deletionJob?.status === "failed" ? deletionJob.error : null,
      missingInXibo: screen.xiboMissingAt !== null,
    },
  };
}

/** Tous les clients, actifs et désactivés (page /admin/clients). */
export async function loadAdminClients(
  ctx: AccessContext,
  options: { data?: DataAccess } = {},
): Promise<(Client & { userCount: number; screenCount: number })[]> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const [clients, users, screens] = await Promise.all([
    data.clients.list(ctx),
    data.users.list(ctx),
    data.screens.list(ctx),
  ]);
  return clients.map((c) => ({
    ...c,
    userCount: users.filter((u) => u.clientId === c.id && u.active).length,
    screenCount: screens.filter((s) => s.clientId === c.id).length,
  }));
}

