// Schéma de la base (Drizzle). Ce fichier ne contient que des définitions de
// tables : il est lu par drizzle-kit (`npm run db:generate`), c'est pourquoi il
// n'importe pas "server-only". L'accès aux données passe par la garde
// `src/server/auth/` (jamais directement par ce module).
//
// Règles :
// - toutes les dates-heures sont des `timestamptz` (instant UTC) ; les dates et
//   heures « de calendrier » des campagnes (date de début, 08:00…) sont stockées
//   telles que saisies et s'interprètent en heure de Paris (Europe/Paris) ;
// - on ne supprime pas un client ni un utilisateur : on le désactive
//   (`active = false`). Les clés étrangères vers `clients` et `users` sont donc
//   en `ON DELETE RESTRICT` (sauf jobs et alertes, purement techniques) ;
// - une ligne qui porte encore des identifiants Xibo (média utilisé, événement
//   planifié…) ne peut pas disparaître en silence : RESTRICT là aussi, pour
//   forcer le nettoyage côté Xibo avant la suppression en base.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID());
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/**
 * Petite table clé/valeur pour les informations techniques de l'application
 * (version du schéma, dernière synchro, etc.).
 */
export const appMeta = pgTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ─── Énumérations ──────────────────────────────────────────────────────────

export const userRole = pgEnum("user_role", ["admin", "client"]);
export const mediaType = pgEnum("media_type", ["image", "video"]);
/** `mediaInventoryStatus` de Xibo : 1 = à jour, 2 = téléchargement, 3 = pas à jour. */
export const screenMediaStatus = pgEnum("screen_media_status", [
  "up_to_date",
  "downloading",
  "out_of_date",
]);
export const campaignFrequency = pgEnum("campaign_frequency", [
  "once",
  "daily",
  "weekdays",
]);
export const campaignMode = pgEnum("campaign_mode", ["replace", "rotation"]);
export const campaignStatus = pgEnum("campaign_status", ["active", "paused"]);
export const expressStatus = pgEnum("express_status", [
  "pending",
  "active",
  "ended",
  "cancelled",
  "failed",
]);
export const jobStatus = pgEnum("job_status", [
  "pending",
  "running",
  "succeeded",
  "failed",
  "waiting",
]);
export const alertLevel = pgEnum("alert_level", ["info", "warning", "critical"]);
/** Qui a créé un job : un utilisateur client, l'équipe Tevee, ou le worker lui-même. */
export const jobCreatorRole = pgEnum("job_creator_role", ["client", "admin", "system"]);

// ─── Clients et utilisateurs ───────────────────────────────────────────────

/** Un commerce client de Tevee. */
export const clients = pgTable("clients", {
  id: id(),
  name: text("name").notNull(),
  city: text("city"),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Utilisateurs de l'application. C'est aussi la table « user » de better-auth
 * (même `id` texte) : better-auth y lit l'e-mail et le nom, mais n'y crée
 * jamais de ligne (pas d'inscription publique, voir src/server/auth/better-auth.ts).
 * Un admin n'a pas de client ; un utilisateur client en a toujours un.
 */
export const users = pgTable(
  "users",
  {
    id: id(),
    /** Toujours en minuscules (unicité insensible à la casse garantie par la base). */
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: userRole("role").notNull(),
    clientId: text("client_id").references(() => clients.id, {
      onDelete: "restrict",
    }),
    active: boolean("active").notNull().default(true),
    /**
     * Compte gérant (T15c1) : vrai = ne voit que les restaurants listés dans
     * `user_restaurants` (aucune ligne = aucun écran, jamais « tout ») ; faux =
     * voit tout son client (franchisé, commerce seul). Jamais vrai pour un admin.
     */
    limitedToRestaurants: boolean("limited_to_restaurants").notNull().default(false),
    /**
     * Langue de l'interface choisie par l'utilisateur (T16a) : « fr » (défaut,
     * aussi pour les comptes existants) ou « en ». Relue avec la session à
     * chaque requête ; modifiable seulement par l'utilisateur lui-même
     * (`users.setOwnLocale`).
     */
    locale: text("locale").notNull().default("fr"),
    /** Champ exigé par better-auth (pas de vérification d'e-mail pour l'instant). */
    emailVerified: boolean("email_verified").notNull().default(false),
    /** Champ exigé par better-auth (non utilisé). */
    image: text("image"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_email_lower_idx").on(sql`lower(${t.email})`),
    index("users_client_id_idx").on(t.clientId),
    check(
      "users_role_client_check",
      sql`(${t.role} = 'admin' AND ${t.clientId} IS NULL) OR (${t.role} = 'client' AND ${t.clientId} IS NOT NULL)`,
    ),
    check("users_limited_client_check", sql`NOT ${t.limitedToRestaurants} OR ${t.role} = 'client'`),
    check("users_locale_check", sql`${t.locale} IN ('fr', 'en')`),
    // Cible de la clé étrangère composée de `user_restaurants` (même client).
    unique("users_id_client_id_unique").on(t.id, t.clientId),
    // Cible de la clé étrangère composée de `invitations` (rôle du compte invité, T152a).
    unique("users_id_role_unique").on(t.id, t.role),
  ],
);

// ─── Connexion (tables de better-auth) ─────────────────────────────────────

/**
 * Sessions ouvertes (une ligne par appareil connecté). Le cookie du navigateur
 * ne contient que le jeton signé ; tout le reste est ici, côté serveur.
 * `acting_as_client_id` : espace client ouvert par un admin (jamais lu depuis
 * le navigateur). Supprimer la ligne = déconnecter l'appareil.
 */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    actingAsClientId: text("acting_as_client_id").references(() => clients.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("sessions_user_id_idx").on(t.userId)],
);

/**
 * Moyens de connexion d'un utilisateur. Pour nous : un seul, « credential »
 * (e-mail + mot de passe), dont `password` contient le mot de passe HACHÉ par
 * better-auth (jamais en clair).
 */
export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("accounts_user_id_idx").on(t.userId),
    uniqueIndex("accounts_provider_account_idx").on(t.providerId, t.accountId),
  ],
);

/** Jetons temporaires de better-auth (non utilisés pour l'instant, table exigée). */
export const verifications = pgTable(
  "verifications",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

// ─── Restaurants (points de vente) ─────────────────────────────────────────

/**
 * Un restaurant (point de vente) d'un client : client → restaurants → écrans.
 * Un client a toujours au moins un restaurant (créé avec lui, ou par la
 * migration 0012 pour les clients existants). N'existe que dans notre base
 * (rien côté Xibo). `closing_time` : heure de fermeture « HH:MM » en heure de
 * Paris, remplie par le commerçant (nulle = pas encore remplie).
 * `open_all_day` (T15d) : ouvert 24 h/24, l'heure de fermeture est ignorée.
 * L'unicité `(id, client_id)` sert de cible à la clé étrangère composée de
 * `screens` : un écran ne peut appartenir qu'à un restaurant de SON client.
 */
export const restaurants = pgTable(
  "restaurants",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    closingTime: text("closing_time"),
    /**
     * Ouvert 24 h/24 (T15d) : pas de fermeture, « Jusqu'à la fermeture » n'est
     * pas proposé. L'heure de fermeture enregistrée est gardée mais ignorée.
     */
    openAllDay: boolean("open_all_day").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("restaurants_id_client_id_unique").on(t.id, t.clientId),
    uniqueIndex("restaurants_client_name_idx").on(t.clientId, sql`lower(btrim(${t.name}))`),
    check(
      "restaurants_closing_time_check",
      sql`${t.closingTime} IS NULL OR ${t.closingTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
  ],
);

/**
 * Restaurants d'un compte gérant (T15c1), lus seulement si
 * `users.limited_to_restaurants` est vrai. Deux clés étrangères composées
 * garantissent par la base que l'utilisateur et le restaurant sont du MÊME
 * client (`client_id` recopié) : impossible de lier un gérant à un restaurant
 * d'un autre client, même par une écriture directe. Utilisateur ou restaurant
 * supprimé : ses lignes partent (cascade). Changer le client d'un utilisateur
 * qui a des lignes est refusé.
 */
export const userRestaurants = pgTable(
  "user_restaurants",
  {
    userId: text("user_id").notNull(),
    restaurantId: text("restaurant_id").notNull(),
    clientId: text("client_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.restaurantId] }),
    index("user_restaurants_restaurant_id_idx").on(t.restaurantId),
    foreignKey({
      name: "user_restaurants_user_client_fk",
      columns: [t.userId, t.clientId],
      foreignColumns: [users.id, users.clientId],
    }).onDelete("cascade"),
    foreignKey({
      name: "user_restaurants_restaurant_client_fk",
      columns: [t.restaurantId, t.clientId],
      foreignColumns: [restaurants.id, restaurants.clientId],
    }).onDelete("cascade"),
  ],
);

// ─── Écrans et médias ──────────────────────────────────────────────────────

/** Un élément tel qu'il a été publié (instantané, voir `screens.published_items`). */
export interface PublishedItem {
  itemId: string;
  mediaId: string;
  durationSeconds: number | null;
  /** Instants ISO (UTC) ou nul. */
  fromAt: string | null;
  toAt: string | null;
}

/**
 * Un écran = un display Xibo. `client_id` nul = écran détecté mais pas encore
 * attribué. Les autres identifiants Xibo sont remplis quand l'écran est
 * préparé (display group, playlist et layout dédiés, événement « toujours »).
 */
export const screens = pgTable(
  "screens",
  {
    id: id(),
    clientId: text("client_id").references(() => clients.id, {
      onDelete: "restrict",
    }),
    /**
     * Restaurant du client auquel l'écran appartient (nul si et seulement si
     * l'écran n'est pas attribué). Clé étrangère composée `(restaurant_id,
     * client_id)` : la base refuse un restaurant d'un autre client. Si une
     * écriture donne un client sans restaurant (ou change de client sans
     * changer de restaurant), un déclencheur de la base choisit le restaurant
     * du client quand il n'en a qu'un (migration 0012) ; sinon l'écriture est
     * refusée.
     */
    restaurantId: text("restaurant_id"),
    name: text("name").notNull(),
    xiboDisplayId: integer("xibo_display_id").notNull().unique(),
    xiboDisplayGroupId: integer("xibo_display_group_id").unique(),
    xiboPlaylistId: integer("xibo_playlist_id").unique(),
    xiboLayoutId: integer("xibo_layout_id").unique(),
    xiboCampaignId: integer("xibo_campaign_id"),
    /**
     * Dossier du client actuel (`tevee-client-<clientId>`). Les objets Xibo de
     * l'écran (groupe, playlist, layout) restent dans le dossier du PREMIER
     * client qui l'a eu : ils ne sont pas déplacés à la réattribution.
     */
    xiboFolderId: integer("xibo_folder_id"),
    online: boolean("online").notNull().default(false),
    mediaStatus: screenMediaStatus("media_status"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastScreenshotAt: timestamp("last_screenshot_at", { withTimezone: true }),
    /**
     * Chemin de la dernière capture, relatif à `STORAGE_DIR`, toujours généré
     * par le serveur (worker). Jamais fourni par un client.
     */
    lastScreenshotPath: text("last_screenshot_path"),
    /**
     * Nombre de lectures consécutives de la liste Xibo sans cet écran. On ne
     * déclare un écran disparu qu'à partir de 3 lectures (`xibo_missing_at`).
     */
    xiboMissingReads: integer("xibo_missing_reads").notNull().default(0),
    /**
     * Instant de la dernière lecture « sans l'écran » comptée : une lecture
     * n'est comptée qu'une fois par intervalle de synchro (une synchro
     * manuelle n'accélère pas la déclaration « introuvable »).
     */
    xiboMissingCountedAt: timestamp("xibo_missing_counted_at", { withTimezone: true }),
    /** Rempli quand l'écran est introuvable dans Xibo (3 lectures sans lui) ; nul sinon. */
    xiboMissingAt: timestamp("xibo_missing_at", { withTimezone: true }),
    /**
     * Contenu envoyé à Xibo par la dernière publication réussie (étape
     * « Envoyée au serveur »), écrit par le worker (tâche `publish`). Sert à
     * compter les « modifications pas encore publiées ». Nul : rien de publié
     * depuis l'attribution au client actuel (remis à nul à la réattribution).
     */
    publishedItems: jsonb("published_items").$type<PublishedItem[]>(),
    /** Instant où ce contenu a été envoyé (nul si rien de publié). */
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /**
     * Qui a demandé cette publication (T67), écrit en même temps que
     * `published_at`. Montré à l'équipe Tevee seulement. Nul : compte supprimé,
     * ou publication d'avant T67.
     */
    publishedByUserId: text("published_by_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * T108b : suppression de l'écran demandée par l'équipe Tevee (tâche
     * `delete_screen`), pas encore finie. Tant qu'elle est remplie, l'écran ne
     * peut pas être attribué. Nul : pas de suppression en cours.
     */
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("screens_client_id_idx").on(t.clientId),
    index("screens_restaurant_id_idx").on(t.restaurantId),
    foreignKey({
      name: "screens_restaurant_client_fk",
      columns: [t.restaurantId, t.clientId],
      foreignColumns: [restaurants.id, restaurants.clientId],
    }).onDelete("restrict"),
    check("screens_restaurant_client_check", sql`(${t.clientId} IS NULL) = (${t.restaurantId} IS NULL)`),
  ],
);

/**
 * Un média de la médiathèque d'un client. `xibo_media_id` nul tant qu'il n'est pas envoyé.
 * Le fichier est stocké sous `STORAGE_DIR/media/<id>.<extension du type>` : son
 * chemin se déduit de l'id et du type MIME (jamais fourni par l'appelant).
 * Vignette, durée et dimensions sont écrites par le worker (ffmpeg/ffprobe).
 */
export const media = pgTable(
  "media",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    type: mediaType("type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    mimeType: text("mime_type").notNull(),
    xiboMediaId: integer("xibo_media_id").unique(),
    /**
     * T19a : version longue d'une vidéo dans Xibo (la vidéo répétée, envoyée
     * quand elle est seule dans la liste d'un écran, pour éviter le flash noir
     * à chaque boucle). Fichier dérivé, jamais montré au commerçant. Écrit
     * seulement par le worker (publication, ménage, suppression du média).
     */
    loopXiboMediaId: integer("loop_xibo_media_id").unique(),
    thumbnailPath: text("thumbnail_path"),
    /** Durée d'une vidéo en millisecondes (ffprobe) ; nulle pour une image ou si inconnue. */
    durationMs: integer("duration_ms"),
    /** Dimensions en pixels (ffprobe) ; nulles si inconnues. */
    width: integer("width"),
    height: integer("height"),
    /**
     * Suppression demandée et en cours (non nul) : la garde refuse alors de
     * l'ajouter à un écran, une campagne ou une diffusion. Écrit par la garde
     * (demande de suppression) et par le worker (levé si Xibo échoue).
     */
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("media_client_id_idx").on(t.clientId),
    check("media_size_check", sql`${t.sizeBytes} >= 0`),
    check(
      "media_metadata_check",
      sql`(${t.durationMs} IS NULL OR ${t.durationMs} >= 0) AND (${t.width} IS NULL OR ${t.width} > 0) AND (${t.height} IS NULL OR ${t.height} > 0)`,
    ),
  ],
);

/**
 * « Ce qui passe sur cet écran » : la liste ordonnée de la playlist dédiée.
 * Supprimer l'écran supprime sa liste ; un média utilisé ne peut pas être
 * supprimé (RESTRICT).
 */
export const screenItems = pgTable(
  "screen_items",
  {
    id: id(),
    screenId: text("screen_id")
      .notNull()
      .references(() => screens.id, { onDelete: "cascade" }),
    mediaId: text("media_id")
      .notNull()
      .references(() => media.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
    /** Durée d'affichage en secondes ; nul = automatique (durée de la vidéo, ou défaut Xibo). */
    durationSeconds: integer("duration_seconds"),
    fromAt: timestamp("from_at", { withTimezone: true }),
    toAt: timestamp("to_at", { withTimezone: true }),
    xiboWidgetId: integer("xibo_widget_id"),
    /**
     * Dernière écriture des réglages visibles de l'élément (durée, période),
     * y compris quand « Annuler » les remet. Ne change PAS quand l'élément est
     * seulement déplacé ou que le worker enregistre son widget : la page
     * « Modifier un écran » garde ainsi une saisie refusée en cours.
     */
    settingsUpdatedAt: timestamp("settings_updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("screen_items_screen_id_idx").on(t.screenId),
    index("screen_items_media_id_idx").on(t.mediaId),
    check("screen_items_position_check", sql`${t.position} >= 0`),
    check(
      "screen_items_duration_check",
      sql`${t.durationSeconds} IS NULL OR ${t.durationSeconds} > 0`,
    ),
    check(
      "screen_items_period_check",
      sql`${t.fromAt} IS NULL OR ${t.toAt} IS NULL OR ${t.toAt} > ${t.fromAt}`,
    ),
  ],
);

// ─── Campagnes ─────────────────────────────────────────────────────────────

const HHMM = "^([01][0-9]|2[0-3]):[0-5][0-9]$";

/** T31 : campagne Xibo précédente d'une campagne Tevee (numéro, nom exact attendu ou `null` s'il est inconnu). */
export interface XiboPreviousCampaign {
  xiboCampaignId: number;
  name: string | null;
}

/**
 * Règle de diffusion saisie par le client. Dates (`start_date`, `end_date`) et
 * heures (`start_time`, `end_time`, « HH:MM ») sont des valeurs de calendrier en
 * heure de Paris : la conversion en instants (et donc les changements d'heure)
 * est faite au moment de créer les événements Xibo (T09).
 * `weekdays` : 1 = lundi … 7 = dimanche (utilisé quand frequency = weekdays).
 * `end_time` accepte « 24:00 » (fin de journée).
 */
export const campaigns = pgTable(
  "campaigns",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    frequency: campaignFrequency("frequency").notNull(),
    weekdays: integer("weekdays").array().notNull().default(sql`'{}'::integer[]`),
    allDay: boolean("all_day").notNull().default(false),
    startTime: text("start_time"),
    endTime: text("end_time"),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }),
    mode: campaignMode("mode").notNull(),
    status: campaignStatus("status").notNull().default("active"),
    priority: integer("priority").notNull().default(0),
    /**
     * Suppression demandée (T09b) : la campagne refuse toute modification ; la
     * ligne est supprimée par la tâche `sync_campaign` une fois tout retiré de Xibo.
     */
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    /** Campagne Xibo qui regroupe les layouts de la campagne (écrit par le worker). */
    xiboCampaignId: integer("xibo_campaign_id"),
    /** Layouts plein écran (un par média, dans l'ordre) de cette campagne Xibo. */
    xiboLayoutIds: integer("xibo_layout_ids").array().notNull().default(sql`'{}'::integer[]`),
    /**
     * Signature du contenu envoyé à Xibo (médias Xibo et durées, dans l'ordre) :
     * si elle change, le worker reconstruit le contenu.
     */
    xiboContentKey: text("xibo_content_key"),
    /**
     * T31 : campagnes Xibo PRÉCÉDENTES de cette campagne (remplacées par un
     * nouveau contenu), gardées jusqu'à ce que le ménage du worker les ait
     * retirées. Numéro et nom exact attendu : seul moyen de les reconnaître
     * si Xibo ne renvoie pas le dossier des campagnes (écrit par le worker).
     */
    xiboPreviousCampaigns: jsonb("xibo_previous_campaigns").$type<XiboPreviousCampaign[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("campaigns_client_id_idx").on(t.clientId),
    check(
      "campaigns_weekdays_check",
      sql`${t.weekdays} <@ ARRAY[1,2,3,4,5,6,7]::integer[] AND (${t.frequency} <> 'weekdays' OR cardinality(${t.weekdays}) > 0)`,
    ),
    check(
      "campaigns_times_check",
      sql.raw(
        `("all_day" AND "start_time" IS NULL AND "end_time" IS NULL) OR (NOT "all_day" AND "start_time" IS NOT NULL AND "end_time" IS NOT NULL AND "start_time" ~ '${HHMM}' AND ("end_time" ~ '${HHMM}' OR "end_time" = '24:00'))`,
      ),
    ),
    check(
      "campaigns_dates_check",
      sql`${t.endDate} IS NULL OR ${t.endDate} >= ${t.startDate}`,
    ),
  ],
);

/** Médias d'une campagne, dans l'ordre. Un média utilisé ne peut pas être supprimé. */
export const campaignMedia = pgTable(
  "campaign_media",
  {
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    mediaId: text("media_id")
      .notNull()
      .references(() => media.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.mediaId] }),
    index("campaign_media_media_id_idx").on(t.mediaId),
  ],
);

/** Écrans visés par une campagne. Un écran visé ne peut pas être supprimé sans nettoyage. */
export const campaignScreens = pgTable(
  "campaign_screens",
  {
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    screenId: text("screen_id")
      .notNull()
      .references(() => screens.id, { onDelete: "restrict" }),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.screenId] }),
    index("campaign_screens_screen_id_idx").on(t.screenId),
  ],
);

/**
 * Événements Xibo créés pour une campagne. RESTRICT : on ne peut pas supprimer
 * une campagne en base tant que ses événements Xibo n'ont pas été supprimés.
 */
export const campaignXiboEvents = pgTable(
  "campaign_xibo_events",
  {
    id: id(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "restrict" }),
    xiboEventId: integer("xibo_event_id").notNull().unique(),
    displayGroupId: integer("display_group_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("campaign_xibo_events_campaign_id_idx").on(t.campaignId)],
);

// ─── Diffusion express ─────────────────────────────────────────────────────

export const expressBroadcasts = pgTable(
  "express_broadcasts",
  {
    id: id(),
    clientId: text("client_id")
      .notNull()
      .references(() => clients.id, { onDelete: "restrict" }),
    /**
     * T112 : vide une fois le média supprimé (permis seulement quand toutes
     * ses diffusions sont finies et retirées de Xibo, `findMediaUsage`) ; la
     * diffusion reste dans l'historique avec « Visuel supprimé ».
     */
    mediaId: text("media_id").references(() => media.id, { onDelete: "set null" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    status: expressStatus("status").notNull().default("pending"),
    /**
     * Raison d'une annulation qui ne vient pas du commerçant (T10b1b) :
     * `replaced` = remplacée sur tous ses écrans par une diffusion plus récente.
     */
    cancelReason: text("cancel_reason").$type<"replaced">(),
    xiboEventId: integer("xibo_event_id").unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("express_broadcasts_client_id_idx").on(t.clientId),
    check("express_broadcasts_period_check", sql`${t.endsAt} > ${t.startsAt}`),
    check("express_broadcasts_cancel_reason_check", sql`${t.cancelReason} IS NULL OR ${t.cancelReason} = 'replaced'`),
  ],
);

export const expressBroadcastScreens = pgTable(
  "express_broadcast_screens",
  {
    broadcastId: text("broadcast_id")
      .notNull()
      .references(() => expressBroadcasts.id, { onDelete: "cascade" }),
    screenId: text("screen_id")
      .notNull()
      .references(() => screens.id, { onDelete: "restrict" }),
    /**
     * Écran repris par une diffusion plus récente du même client (T10b1b) :
     * la diffusion ne vise plus cet écran (le lien est gardé pour l'historique
     * et pour prévenir l'écran lors du retrait dans Xibo).
     */
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.broadcastId, t.screenId] }),
    index("express_broadcast_screens_screen_id_idx").on(t.screenId),
  ],
);

// ─── Jobs, alertes, audit ──────────────────────────────────────────────────

/** Une étape d'un job, affichée telle quelle dans l'interface. */
export interface JobStep {
  key: string;
  label: string;
  status: "pending" | "running" | "succeeded" | "failed" | "waiting" | "skipped";
}

/**
 * Types de jobs autorisés (liste fermée, vérifiée aussi par la base). En
 * ajouter un = modifier cette liste et générer une migration.
 */
export const JOB_TYPES = [
  "prepare_screen", // T06 : préparer un écran attribué dans Xibo
  "upload_media", // T07 : envoyer un média vers la médiathèque Xibo
  "delete_media", // T07 : supprimer un média (Xibo, base, fichiers)
  "publish", // T08 : publier la playlist d'un écran
  "sync_campaign", // T09 : créer / mettre à jour / retirer les événements d'une campagne
  "sync_express", // T10 : lancer, annuler ou terminer une diffusion express
  "sync", // T05 : synchro des états des écrans
  "reconcile", // T13 : réconciliation base ↔ Xibo
  "screenshot", // T05 : demander une capture d'écran et la stocker
  "delete_screen", // T108b : supprimer un écran libéré (objets Xibo dédiés, puis la ligne)
] as const;
export type JobType = (typeof JOB_TYPES)[number];

/**
 * Types réservés à l'équipe Tevee et au worker : un client ne peut pas les
 * créer, et le worker refuse d'exécuter un job de ce type créé par un client.
 */
export const SYSTEM_JOB_TYPES = ["prepare_screen", "sync", "reconcile", "delete_screen"] as const satisfies readonly JobType[];

/** Action longue (publier, envoyer une vidéo…) exécutée par le worker. */
export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    clientId: text("client_id").references(() => clients.id, {
      onDelete: "cascade",
    }),
    type: text("type").$type<JobType>().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: jobStatus("status").notNull().default("pending"),
    currentStep: text("current_step"),
    steps: jsonb("steps").$type<JobStep[]>().notNull().default([]),
    attempts: integer("attempts").notNull().default(0),
    /** Message d'erreur lisible par un non-développeur. */
    error: text("error"),
    /**
     * Rôle de l'auteur du job, écrit par la garde (jamais fourni par
     * l'appelant). Par défaut « client » : le moins de droits possible.
     */
    createdByRole: jobCreatorRole("created_by_role").notNull().default("client"),
    /**
     * Dernière personne qui a demandé ce job (T67), écrite par la garde d'après
     * la session (jamais fournie par l'appelant) : changée quand « Publier »
     * est recliqué sur une publication active. Nul : job créé par le worker,
     * compte supprimé, ou job d'avant T67.
     */
    requestedByUserId: text("requested_by_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * Pas avant cet instant (nul = tout de suite) : nouvelle tentative
     * différée, job en attente, ou fin du bail d'un job en cours (passé ce
     * délai, un job « running » est considéré comme abandonné par son worker).
     */
    runAfter: timestamp("run_after", { withTimezone: true }),
    /**
     * La dernière tentative s'est arrêtée sans savoir si Xibo a exécuté
     * l'action (`resultatIncertain`, ou worker arrêté en cours de route) :
     * vérifier dans Xibo avant de recommencer.
     */
    resultUncertain: boolean("result_uncertain").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("jobs_client_id_idx").on(t.clientId),
    index("jobs_status_idx").on(t.status),
    // Listes (T37) : tâches d'un type, pour un client ou pour toute l'équipe
    // Tevee (mesures et index écartés : docs/decisions.md).
    index("jobs_type_client_idx").on(t.type, t.clientId),
    // Une seule demande de capture active par écran et par client (double clic).
    uniqueIndex("jobs_screenshot_active_idx")
      .on(sql`coalesce(${t.clientId}, '')`, sql`(${t.payload} ->> 'screenId')`)
      .where(sql`${t.type} = 'screenshot' AND ${t.status} IN ('pending', 'running', 'waiting')`),
    // Une seule tâche active (envoi ou suppression) par média : pas d'envoi en
    // double, pas de suppression pendant un envoi.
    uniqueIndex("jobs_media_active_idx")
      .on(sql`coalesce(${t.clientId}, '')`, sql`(${t.payload} ->> 'mediaId')`)
      .where(
        sql`${t.type} IN ('upload_media', 'delete_media') AND ${t.status} IN ('pending', 'running', 'waiting')`,
      ),
    // Une seule publication active par écran : deux tâches n'écrivent jamais
    // en même temps dans la même playlist (double clic → la même tâche).
    uniqueIndex("jobs_publish_active_idx")
      .on(sql`(${t.payload} ->> 'screenId')`)
      .where(sql`${t.type} = 'publish' AND ${t.status} IN ('pending', 'running', 'waiting')`),
    // Une seule synchronisation active par campagne (T09b) : deux tâches ne
    // modifient jamais en même temps la même campagne dans Xibo.
    // Index par client : une tâche d'un autre client (payload non fiable) ne bloque ni ne remplace jamais celle-ci.
    uniqueIndex("jobs_campaign_active_idx")
      .on(sql`coalesce(${t.clientId}, '')`, sql`(${t.payload} ->> 'campaignId')`)
      .where(sql`${t.type} = 'sync_campaign' AND ${t.status} IN ('pending', 'running', 'waiting')`),
    // Une seule tâche active par diffusion express (T10a), par client comme pour les campagnes.
    uniqueIndex("jobs_express_active_idx")
      .on(sql`coalesce(${t.clientId}, '')`, sql`(${t.payload} ->> 'broadcastId')`)
      .where(sql`${t.type} = 'sync_express' AND ${t.status} IN ('pending', 'running', 'waiting')`),
    // Toutes les tâches d'une diffusion express, terminées comprises (T56) : sans
    // lui, la base relit toutes les tâches du client pour chaque diffusion.
    // Volontairement sans WHERE et avec le type en dernier : les autres formes
    // font choisir de mauvais plans à PostgreSQL (mesures : docs/decisions.md).
    index("jobs_client_broadcast_type_idx").on(t.clientId, sql`(${t.payload} ->> 'broadcastId')`, t.type),
    check("jobs_attempts_check", sql`${t.attempts} >= 0`),
    check(
      "jobs_type_check",
      sql.raw(`"type" IN (${JOB_TYPES.map((v) => `'${v}'`).join(", ")})`),
    ),
  ],
);

/**
 * Alertes (T12). Créées et résolues par le worker (accès système) ; l'équipe
 * Tevee peut les « marquer comme traitées ».
 * - `message` : texte TECHNIQUE pour l'équipe Tevee (peut citer Xibo, une
 *   route, un code HTTP). Jamais montré au commerçant : son texte à lui est
 *   tiré d'une liste fermée d'après `type` et `details` (src/server/alerts/).
 * - `admin_only` : alerte réservée à l'équipe Tevee (écran introuvable dans
 *   Xibo, tâche de l'équipe…), jamais visible d'un client ni d'un admin
 *   « dans l'espace » d'un client.
 * - `target_type` / `target_id` : la cible (écran, média, tâche) ; au plus
 *   une alerte ouverte par type et par cible (index unique partiel).
 * - `episode` : pour une alerte qui suit un état (écran hors ligne), la
 *   coupure concernée ; une même coupure n'ouvre jamais deux alertes, même si
 *   la première a été marquée comme traitée.
 * - `notify_claimed_at` / `notified_at` : e-mail à l'équipe Tevee réservé
 *   (envoi en cours) / réellement envoyé.
 */
export const alerts = pgTable(
  "alerts",
  {
    id: id(),
    clientId: text("client_id").references(() => clients.id, {
      onDelete: "cascade",
    }),
    type: text("type").notNull(),
    message: text("message").notNull(),
    level: alertLevel("level").notNull().default("warning"),
    resolved: boolean("resolved").notNull().default(false),
    adminOnly: boolean("admin_only").notNull().default(false),
    targetType: text("target_type"),
    targetId: text("target_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    episode: text("episode"),
    /** E-mail réservé par un worker (envoi en cours) ; repris par un autre après quelques minutes si `notified_at` reste nul. */
    notifyClaimedAt: timestamp("notify_claimed_at", { withTimezone: true }),
    /** E-mail réellement parti (écrit seulement après le succès de l'envoi SMTP). */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    /** Membre de l'équipe Tevee qui a marqué l'alerte comme traitée (nul : résolue seule). */
    handledByUserId: text("handled_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("alerts_client_id_idx").on(t.clientId),
    index("alerts_open_idx").on(t.resolved, t.createdAt),
    // Au plus une alerte « Xibo injoignable » active à la fois.
    uniqueIndex("alerts_xibo_unreachable_active_idx")
      .on(t.type)
      .where(sql`${t.type} = 'xibo_unreachable' AND NOT ${t.resolved}`),
    // Au plus une alerte ouverte par type et par cible (pas de doublon, même avec deux workers).
    uniqueIndex("alerts_target_open_idx")
      .on(t.type, t.targetType, t.targetId)
      .where(sql`${t.targetId} IS NOT NULL AND NOT ${t.resolved}`),
    // Une même coupure (épisode) n'ouvre qu'une alerte, même après « traitée ».
    uniqueIndex("alerts_episode_idx")
      .on(t.type, t.targetType, t.targetId, t.episode)
      .where(sql`${t.episode} IS NOT NULL`),
  ],
);

/**
 * Journal d'audit (lignes jamais modifiées). `actor_user_id` est toujours la
 * personne réelle (l'admin, même quand il agit dans l'espace d'un client) ;
 * `acting_as_client_id` est rempli quand un admin a « ouvert l'espace » d'un
 * client ; `client_id` est le client concerné par l'action (nul pour une action
 * purement admin).
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    actingAsClientId: text("acting_as_client_id").references(() => clients.id, {
      onDelete: "restrict",
    }),
    clientId: text("client_id").references(() => clients.id, {
      onDelete: "restrict",
    }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Heure de l'écriture de la ligne (T84b), et non du début de la transaction
     * (`now()`) : les lignes d'une même transaction gardent leur ordre.
     */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index("audit_log_client_id_idx").on(t.clientId),
    index("audit_log_acting_as_client_id_idx").on(t.actingAsClientId),
    index("audit_log_created_at_idx").on(t.createdAt),
    index("audit_log_action_idx").on(t.action),
  ],
);

/**
 * Signe de vie du worker (T65) : une seule ligne, rien d'un client. Écrite par
 * la boucle principale du worker à la fin de chaque synchro ; règle de lecture
 * dans `src/server/health/rules.ts`.
 */
export const serviceHeartbeat = pgTable(
  "service_heartbeat",
  {
    id: integer("id").primaryKey().default(1),
    /** Dernière synchro terminée, réussie ou non. */
    lastRunAt: timestamp("last_run_at", { withTimezone: true }).notNull(),
    /** Dernière synchro RÉUSSIE (Xibo a répondu). Nul : jamais encore. */
    lastSyncOkAt: timestamp("last_sync_ok_at", { withTimezone: true }),
    /** Première synchro réussie après la dernière interruption. Nul : aucune interruption connue. */
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    /** Dernière synchro réussie avant cette interruption, hors reprise en cours (T70). Nul : inconnu. */
    okBeforeInterruptionAt: timestamp("ok_before_interruption_at", { withTimezone: true }),
    /** Coupures rapprochées (T74) : débuts des dernières périodes de calme entières, puis de celle en cours. Nul : aucune. */
    contactWindows: timestamp("contact_windows", { withTimezone: true }).array(),
  },
  (t) => [check("service_heartbeat_single_row", sql`${t.id} = 1`)],
);

/**
 * État du service (T66) : une seule ligne, rien d'un client. E-mails d'alerte
 * (réglage vu par le worker, dernier envoi réussi, échec en cours), dernière
 * demande d'e-mail d'essai, place libre sur le disque des fichiers, dernière
 * sauvegarde (T71). Écrite par
 * le worker, sauf la demande d'essai (équipe Tevee, via la garde). Règles de
 * lecture dans `src/server/health/service-state.ts`.
 */
export const serviceState = pgTable(
  "service_state",
  {
    id: integer("id").primaryKey().default(1),
    /** Envoi réglé, d'après le worker. Nul : aucun worker ne l'a encore dit. */
    emailEnabled: boolean("email_enabled"),
    /** Pourquoi l'envoi est éteint (noms des réglages, jamais leur valeur). */
    emailDisabledReason: text("email_disabled_reason"),
    /** Dernier e-mail (alerte ou essai) accepté par le serveur d'e-mail. */
    emailLastOkAt: timestamp("email_last_ok_at", { withTimezone: true }),
    /** Premier échec depuis le dernier envoi réussi. Nul : pas d'échec en cours. */
    emailFailingSince: timestamp("email_failing_since", { withTimezone: true }),
    /** Dernière erreur d'envoi, identifiants SMTP masqués. */
    emailLastError: text("email_last_error"),
    /** Dernière demande d'e-mail d'essai. */
    emailTestId: text("email_test_id"),
    emailTestRequestedAt: timestamp("email_test_requested_at", { withTimezone: true }),
    emailTestStatus: text("email_test_status").$type<"pending" | "sending" | "sent" | "failed">(),
    emailTestFinishedAt: timestamp("email_test_finished_at", { withTimezone: true }),
    /** Essai raté : l'erreur (identifiants masqués). Essai parti : adresses refusées, nul si aucune (T73). */
    emailTestError: text("email_test_error"),
    /** Place libre (octets) du disque de STORAGE_DIR, et date de la mesure. */
    diskFreeBytes: bigint("disk_free_bytes", { mode: "number" }),
    diskCheckedAt: timestamp("disk_checked_at", { withTimezone: true }),
    /** Début de la période « place faible » en cours (une alerte par période). */
    diskLowSince: timestamp("disk_low_since", { withTimezone: true }),
    /**
     * Sauvegardes (T71) : ce que le worker a vu dans BACKUP_DIR, et quand. `none`
     * avec une `backupLastAt` : la sauvegarde connue n'y est plus (T75a).
     * `future` : il n'y a que des sauvegardes datées dans le futur (T77a) ;
     * `future_unreadable` : pareil, avec aussi des sauvegardes illisibles (T79a).
     */
    backupStatus: text("backup_status").$type<"off" | "unreadable" | "none" | "future" | "future_unreadable" | "found">(),
    backupCheckedAt: timestamp("backup_checked_at", { withTimezone: true }),
    /** Début de la dernière sauvegarde complète connue (gardé si le dossier devient illisible ou vide). */
    backupLastAt: timestamp("backup_last_at", { withTimezone: true }),
    /** Premier constat « aucune sauvegarde connue ». */
    backupMissingSince: timestamp("backup_missing_since", { withTimezone: true }),
    /** Pourquoi le dossier n'a pas pu être lu (chemin du serveur : équipe Tevee seulement). */
    backupError: text("backup_error"),
    /** Début de la période « pas de sauvegarde récente » en cours (une alerte par période). */
    backupLateSince: timestamp("backup_late_since", { withTimezone: true }),
  },
  (t) => [check("service_state_single_row", sql`${t.id} = 1`)],
);

/**
 * Invitations des commerçants par e-mail (T107a). Le jeton du lien n'est
 * JAMAIS stocké en clair : `token_hash` est son SHA-256. Pour que le worker
 * puisse écrire l'e-mail, le lien est gardé chiffré (`link_ciphertext`,
 * AES-256-GCM, clé tirée de BETTER_AUTH_SECRET) jusqu'à l'envoi réussi, au
 * renvoi ou à l'acceptation, puis effacé. La table sert aussi de file d'envoi
 * (comme `alerts.notified_at`) : `email_status`, essais, prochain essai.
 * Une invitation n'est jamais réutilisée : un renvoi en crée une nouvelle et
 * marque l'ancienne `replaced_at`.
 * T152a : une invitation peut aussi être celle d'un membre de l'équipe Tevee
 * (compte admin) : `client_id` nul et `user_role = 'admin'`. La base garantit
 * la cohérence avec le compte invité : `(user_id, user_role)` désigne le compte
 * ET son rôle, `(user_id, client_id)` son client quand il y en a un, et le rôle
 * va avec la présence du client (voir docs/decisions.md, T152a).
 */
export const invitations = pgTable(
  "invitations",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** Client du commerçant invité ; nul pour un membre de l'équipe Tevee (T152a). */
    clientId: text("client_id").references(() => clients.id, { onDelete: "restrict" }),
    /** Rôle du compte invité (T152a) : « client » (commerçant) ou « admin » (équipe Tevee). */
    userRole: userRole("user_role").notNull().default("client"),
    /** SHA-256 (hexadécimal) du jeton du lien. */
    tokenHash: text("token_hash").notNull(),
    createdAt: createdAt(),
    /** 72 h après la création. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Mot de passe choisi : le lien ne marche plus. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    /** Invitation renvoyée : ce lien-ci ne marche plus. */
    replacedAt: timestamp("replaced_at", { withTimezone: true }),
    /** Lien chiffré pour le worker ; effacé dès l'envoi réussi, le renvoi ou l'acceptation. */
    linkCiphertext: text("link_ciphertext"),
    emailStatus: text("email_status").$type<"pending" | "sending" | "sent" | "failed">().notNull().default("pending"),
    emailAttempts: integer("email_attempts").notNull().default(0),
    /** Prochain essai d'envoi au plus tôt. */
    emailNextAttemptAt: timestamp("email_next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    /** Envoi pris par un worker (repris après quelques minutes s'il ne finit pas). */
    emailClaimedAt: timestamp("email_claimed_at", { withTimezone: true }),
    emailSentAt: timestamp("email_sent_at", { withTimezone: true }),
    /** Dernière erreur d'envoi, identifiants SMTP masqués, jamais le lien. */
    emailLastError: text("email_last_error"),
  },
  (t) => [
    uniqueIndex("invitations_token_hash_idx").on(t.tokenHash),
    index("invitations_user_id_idx").on(t.userId),
    index("invitations_client_id_idx").on(t.clientId),
    index("invitations_email_queue_idx")
      .on(t.emailNextAttemptAt)
      .where(sql`${t.emailStatus} IN ('pending', 'sending')`),
    check("invitations_email_status_check", sql`${t.emailStatus} IN ('pending', 'sending', 'sent', 'failed')`),
    // T152a : commerçant ⇔ client renseigné ; équipe Tevee ⇔ aucun client.
    check(
      "invitations_role_client_check",
      sql`(${t.userRole} = 'admin' AND ${t.clientId} IS NULL) OR (${t.userRole} = 'client' AND ${t.clientId} IS NOT NULL)`,
    ),
    // Le rôle noté est celui du compte invité…
    foreignKey({
      name: "invitations_user_role_fk",
      columns: [t.userId, t.userRole],
      foreignColumns: [users.id, users.role],
    }).onDelete("restrict"),
    // … et le client noté, celui du compte (vérifié quand il y en a un).
    foreignKey({
      name: "invitations_user_client_fk",
      columns: [t.userId, t.clientId],
      foreignColumns: [users.id, users.clientId],
    }).onDelete("restrict"),
  ],
);

/**
 * E-mails d'information « l'adresse de votre compte a changé » (T151a), un
 * par adresse (l'ancienne et la nouvelle). Comme `invitations`, la table sert
 * de file d'envoi au worker : `email_status`, essais, prochain essai. Les
 * lignes ne sont créées que si l'envoi d'e-mails est réglé au moment du
 * changement. Elles ne contiennent ni mot de passe ni lien.
 */
export const emailChangeNotices = pgTable(
  "email_change_notices",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** « old » : envoyé à l'ancienne adresse ; « new » : à la nouvelle. */
    kind: text("kind").$type<"old" | "new">().notNull(),
    /** Destinataire (en minuscules), copié au moment du changement. */
    toEmail: text("to_email").notNull(),
    /**
     * Le compte avait un mot de passe au moment du changement (tour 2) : sinon
     * (invité qui ne l'a pas encore choisi) l'e-mail ne parle pas de mot de passe.
     */
    hasPassword: boolean("has_password").notNull().default(true),
    createdAt: createdAt(),
    emailStatus: text("email_status").$type<"pending" | "sending" | "sent" | "failed">().notNull().default("pending"),
    emailAttempts: integer("email_attempts").notNull().default(0),
    emailNextAttemptAt: timestamp("email_next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    emailClaimedAt: timestamp("email_claimed_at", { withTimezone: true }),
    emailSentAt: timestamp("email_sent_at", { withTimezone: true }),
    /** Dernière erreur d'envoi, identifiants SMTP masqués. */
    emailLastError: text("email_last_error"),
  },
  (t) => [
    index("email_change_notices_user_id_idx").on(t.userId),
    index("email_change_notices_queue_idx")
      .on(t.emailNextAttemptAt)
      .where(sql`${t.emailStatus} IN ('pending', 'sending')`),
    check("email_change_notices_kind_check", sql`${t.kind} IN ('old', 'new')`),
    check("email_change_notices_status_check", sql`${t.emailStatus} IN ('pending', 'sending', 'sent', 'failed')`),
  ],
);
