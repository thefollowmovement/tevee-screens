// Garde d'accès centralisée : SEULE porte d'entrée vers les données métier.
//
// Chaque fonction prend en premier argument le contexte de l'utilisateur
// (`AccessContext`) et limite automatiquement lectures et écritures à son
// client. Un admin voit tout ; quand il « ouvre l'espace » d'un client
// (`actingAsClientId`), il est limité à ce client et le journal d'audit
// enregistre l'admin réel. Une ressource d'un autre client est signalée comme
// introuvable (`NotFoundError`), jamais comme interdite, pour ne pas révéler
// son existence. Un compte gérant (`restaurantIds`, T15c1) ne voit que les
// écrans de ses restaurants ; un restaurant de son client hors de sa liste est
// aussi « introuvable ». Réglage : `users.setRestaurantAccess` (équipe Tevee).
import "server-only";
import type { Database } from "@/server/db";
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { alertsRepository } from "./repositories/alerts";
import { auditLogRepository } from "./repositories/audit-log";
import { campaignsRepository } from "./repositories/campaigns";
import { clientsRepository } from "./repositories/clients";
import { databaseCompatibilityRepository } from "./repositories/database-compatibility";
import { expressBroadcastsRepository } from "./repositories/express-broadcasts";
import { jobsRepository } from "./repositories/jobs";
import { mediaRepository } from "./repositories/media";
import { publicationsRepository } from "./repositories/publications";
import { restaurantsRepository } from "./repositories/restaurants";
import { screenItemsRepository } from "./repositories/screen-items";
import { screensRepository } from "./repositories/screens";
import { readServiceHeartbeat, serviceHeartbeatRepository } from "./repositories/service-heartbeat";
import { serviceStateRepository } from "./repositories/service-state";
import { usersRepository } from "./repositories/users";

export type { AccessContext } from "./context";
export { AccessDeniedError, localizedErrorMessage, NotFoundError, OtherTabError, ValidationError } from "./errors";
export { ScreenInCampaignsError, type BlockingCampaign } from "./repositories/campaign-release";
export type { Alert, AlertCreate, AlertListOptions, AlertUpdate, ClientAlert } from "./repositories/alerts";
export type { AuditLogEntry, AuditLogRow, AuditSearch } from "./repositories/audit-log";
export { clampPage } from "./repositories/audit-log";
export type {
  Campaign,
  CampaignCreate,
  CampaignRuleFields,
  CampaignSaveInput,
  CampaignUpdate,
  CampaignXiboEvent,
} from "./repositories/campaigns";
export { CAMPAIGN_BEING_DELETED, CAMPAIGN_SYNC_REQUESTS_KEY } from "./repositories/campaigns";
export {
  CLIENT_STATE_AT_KEY,
  CLIENT_STATE_KEY,
  EXPRESS_CANCEL_CLIENT_INACTIVE,
  screensToCleanUp,
  summarizeClientStateJobs,
  tallyClientStateJobs,
  type ClientStateChange,
  type ClientStateJobCounts,
  type ClientStopRetry,
  type ClientStateMarker,
} from "./repositories/client-state";
export { CAMPAIGN_SHARED_DENIED, EXPRESS_SHARED_DENIED, type SharedAccess } from "./repositories/shared-scope";
export type { Client, ClientCreate, ClientUpdate } from "./repositories/clients";
export type { DatabaseProblem } from "@/server/db/compatibility";
export type {
  ExpressBroadcast,
  ExpressBroadcastCreate,
  ExpressBroadcastGroupsStart,
  ExpressBroadcastStart,
  ExpressBroadcastUpdate,
  ExpressLatestJob,
  ExpressReplacement,
} from "./repositories/express-broadcasts";
export {
  EXPRESS_ALREADY_OVER,
  EXPRESS_RAW_WRITE_DENIED,
  isExpressCancellable,
  EXPRESS_SYNC_REQUESTS_KEY,
  EXPRESS_AFTER_FAILURE_KEY,
  EXPRESS_DELETE_SCHEDULED,
  EXPRESS_CANCEL_REPLACED,
  ExpressFieldError,
} from "./repositories/express-broadcasts";
export {
  EXPRESS_AUTO_RETRY_KEY,
  EXPRESS_EVENT_MAYBE_KEY,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_REPLACEMENT_CHAIN_MAX,
  EXPRESS_WAITING_REPLACEMENT,
  expressReplacementChain,
  wakeExpressJobsWaitingFor,
  wakeExpressJobsWaitingForChain,
  expressEventMaybeLeft,
  expressJobOfBroadcast,
  expressNotRemoved,
  hasActiveExpressJob,
  insertExpressJobUnlessActive,
  lastExpressJobFailed,
} from "./express-job-keys";
export type { Job, JobCreate, JobUpdate } from "./repositories/jobs";
export { THUMBNAIL_RETRY_KEY } from "./repositories/jobs";
export type { Media, MediaCreate, MediaUpdate, MediaUsage } from "./repositories/media";
/** Lecture gardée utilisable dans une transaction (le worker l'appelle sous verrou). */
export { findMediaUsage, MEDIA_BEING_DELETED, MEDIA_USED_ELSEWHERE } from "./repositories/media";
/** Recherche par nom telle qu'elle filtre (T14x : la page la réaffiche telle quelle). */
export { cleanSearch, MAX_SEARCH_LENGTH } from "./repositories/media";
export { PUBLISH_REQUESTS_KEY, SCREEN_NOT_READY } from "./repositories/publications";
export type { Restaurant, RestaurantWithScreenCount } from "./repositories/restaurants";
export {
  cleanClosingTime,
  cleanRestaurantName,
  CLOSING_TIME_INVALID,
  OPEN_ALL_DAY_INVALID,
  RESTAURANT_NAME_MAX_LENGTH,
  RESTAURANT_NAME_TAKEN,
  RESTAURANT_REQUIRED,
} from "./repositories/restaurants";
export { MAX_ITEM_DURATION_SECONDS } from "./repositories/screen-items";
export type {
  RestoreResult,
  ScreenItem,
  ScreenItemCreate,
  ScreenItemUpdate,
} from "./repositories/screen-items";
export type {
  AssignmentExpectation,
  Screen,
  ScreenAssignment,
  ScreenCreate,
  ScreenUpdate,
} from "./repositories/screens";
export { SCREEN_CHANGED_MEANWHILE, SCREEN_NAME_MAX_LENGTH, unassignedScreenName } from "./repositories/screens";
/** Équipe Tevee hors de l'espace d'un client (sinon AccessDeniedError). */
export { requireGlobalAdmin, RESTRICTED_ACCOUNT_DENIED } from "./context";
/** Forme possible d'un identifiant reçu de l'extérieur (même règle que la garde), sans lever. */
export { isIdentifier } from "./context";
export type { User, UserCreate, UserUpdate } from "./repositories/users";
export { RESTAURANT_CHOICE_REQUIRED, USER_EMAIL_TAKEN } from "./repositories/users";

/** Construit l'ensemble des dépôts gardés sur une base donnée (tests, worker). */
export function createDataAccess(db: Database) {
  return {
    clients: clientsRepository(db),
    users: usersRepository(db),
    screens: screensRepository(db),
    screenItems: screenItemsRepository(db),
    media: mediaRepository(db),
    campaigns: campaignsRepository(db),
    expressBroadcasts: expressBroadcastsRepository(db),
    jobs: jobsRepository(db),
    publications: publicationsRepository(db),
    restaurants: restaurantsRepository(db),
    alerts: alertsRepository(db),
    auditLog: auditLogRepository(db),
    serviceHeartbeat: serviceHeartbeatRepository(db),
    serviceState: serviceStateRepository(db),
    databaseCompatibility: databaseCompatibilityRepository(db),
  };
}

export type DataAccess = ReturnType<typeof createDataAccess>;

let shared: DataAccess | undefined;

/**
 * Dépôts gardés sur la base de l'application (à utiliser dans les pages et
 * actions). Un jeu de dépôts par paquet Next (leurs erreurs sont testées par
 * `instanceof` dans ce même paquet), tous sur la base unique du processus.
 */
export function getDataAccess(): DataAccess {
  shared ??= createDataAccess(getSystemDatabase().db);
  return shared;
}

/**
 * Signe de vie du worker pour la route de santé (T65), appelée sans session :
 * seule lecture ouverte sans contexte, d'une table qui ne contient rien d'un
 * client.
 */
export async function readHeartbeatWithoutSession() {
  return readServiceHeartbeat(getSystemDatabase().db);
}
