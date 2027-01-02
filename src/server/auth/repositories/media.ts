import "server-only";
import { translate } from "@/i18n";
import { and, asc, desc, eq, ilike, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/server/db";
import {
  campaignMedia,
  campaigns,
  expressBroadcasts,
  media,
  screenItems,
  screens,
} from "@/server/db/schema";
import { writeAudit } from "../audit";
import { expressNotRemoved } from "../express-job-keys";
import {
  allowedFields,
  assertNoForbiddenCharacters,
  assertOnlyFields,
  firstOrNotFound,
  ownerForCreate,
  assertIdentifier,
  isRestricted,
  requireGlobalAdmin,
  resolveScope,
  scopeCondition,
  type AccessContext,
  type Executor,
  type WithOptionalClient,
} from "../context";
import { NotFoundError, ValidationError } from "../errors";
import { resolveUnblockedDeleteMediaAlerts } from "./alerts";
import { dropActiveThumbnailRetry, hasActiveDeleteMediaJob, insertJob, markDeleteMediaJobsUnblocked, type Job } from "./jobs";
import { screenScopeCondition } from "./screen-scope";
import {
  broadcastEditableCondition,
  broadcastVisibleCondition,
  campaignEditableCondition,
  campaignVisibleCondition,
} from "./shared-scope";

export type Media = typeof media.$inferSelect;
/** Nom d'un média → message si un caractère interdit s'y trouve (T14t). */
const MEDIA_TEXT_ERRORS = { name: "mediaError.nameInvalid" } as const;
type MediaInsert = typeof media.$inferInsert;
export type MediaCreate = WithOptionalClient<Omit<MediaInsert, "id" | "createdAt" | "updatedAt">>;
export type MediaUpdate = Partial<
  Pick<MediaInsert, "name" | "thumbnailPath" | "xiboMediaId" | "durationMs" | "width" | "height">
>;

/** Endroit où un média est utilisé (empêche sa suppression). */
export type MediaUsage =
  | { kind: "screen"; id: string; name: string }
  | { kind: "campaign"; id: string; name: string }
  | { kind: "express"; id: string; startsAt: Date; endsAt: Date; status: string };

/** Champs écrits par le serveur (worker, envoi vers Xibo), jamais par un client. */
const SYSTEM_FIELDS = ["xiboMediaId", "thumbnailPath", "durationMs", "width", "height"] as const;

/** Types MIME acceptés, avec le type de média correspondant (voir src/server/media/formats.ts). */
const MIME_KIND: Record<string, Media["type"]> = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "video/mp4": "video",
};

/** Média dont la suppression est en cours : plus aucune nouvelle utilisation. */
export const MEDIA_BEING_DELETED = translate("fr", "mediaError.beingDeleted");

/**
 * Compte gérant (T15c1) : le visuel est aussi utilisé hors de ses restaurants
 * (écran d'un autre restaurant, campagne ou diffusion express). Les écrans
 * d'autrui ne sont jamais nommés.
 */
export const MEDIA_USED_ELSEWHERE = translate("fr", "mediaError.usedElsewhere");

/** Longueur maximale d'une recherche par nom (au-delà, elle est coupée). */
export const MAX_SEARCH_LENGTH = 100;

/**
 * Caractères de contrôle (Cc) qui sont des blancs (T14w) : tabulation, saut de
 * ligne, tabulation verticale, saut de page, retour chariot (les seuls Cc que
 * `\s` de JavaScript lit comme des blancs) et U+0085 (blanc pour Unicode).
 * Lus comme une espace dans le NOM seulement (ancien nom d'avant T14t) ; la
 * recherche, elle, retire tous les contrôles (voir `cleanSearch`).
 */
const BLANK_CONTROL = /[\t\n\v\f\r\u0085]/u;

/**
 * Recherche nettoyée : sans caractères de contrôle (NUL, tabulation, saut de
 * ligne… tous retirés, comme dans le nom gardé à l'envoi d'un fichier) ni de
 * mise en forme (liants U+200C/U+200D compris), sans séparateurs de ligne ou
 * de paragraphe (U+2028, U+2029, retirés comme dans le nom gardé d'un
 * fichier), sans moitié d'emoji isolée, en forme composée NFC (« é » d'un
 * seul caractère, même collé depuis un nom de fichier de Mac où l'accent est
 * séparé), espaces (insécables et toute la catégorie Zs comprises) regroupées
 * en une espace ordinaire, longueur bornée. Comparée au nom vu par
 * `searchableName` (même forme, T14v), pas au nom brut. Seul écart (T14w) :
 * dans le nom, un contrôle blanc (tabulation…) est lu comme une espace ; une
 * recherche collée depuis un ancien nom qui en contenait ne le retrouve donc
 * pas (limite connue, voir docs/decisions.md).
 *
 * La coupe à `MAX_SEARCH_LENGTH` se fait en dernier, après la forme NFC, par
 * points de code : une lettre et ses accents (ou une syllabe coréenne collée
 * en jamos) sont déjà réunis en un seul caractère quand une forme composée
 * existe. Si la coupe sépare encore deux points de code d'un même caractère
 * affiché (accent sans forme composée, drapeau, teinte de peau d'un emoji),
 * la recherche coupée reste un début de la recherche entière : tout nom qui
 * contient la recherche entière contient aussi la recherche coupée, il est
 * donc toujours trouvé.
 */
export function cleanSearch(search: unknown): string {
  if (typeof search !== "string") return "";
  const cleaned = search
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "")
    .normalize("NFC")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(cleaned).slice(0, MAX_SEARCH_LENGTH).join("").trim();
}

/** Caractères du nom remplacés par `searchableText` (voir `nameSearchCharacters`). */
export type NameSearchCharacters = {
  spaces: string;
  removed: string;
  blankControls: string;
  controls: string;
};

/**
 * Caractères du nom que `searchableName` remplace : `spaces` (toute la
 * catégorie Zs sauf l'espace ordinaire : insécables U+00A0 et U+202F,
 * cadratin U+2003, fine U+2009, idéographique U+3000…) et `blankControls`
 * (contrôles qui sont des blancs, `BLANK_CONTROL` : tabulation, saut de
 * ligne… d'un nom enregistré avant T14t) → espace ordinaire ; `removed` (mise
 * en forme invisible Cf, liants U+200C/U+200D compris, et séparateurs
 * U+2028/U+2029) et `controls` (autres contrôles Cc, sauf le caractère nul
 * que PostgreSQL refuse dans un texte et qui ne peut donc pas être dans un
 * nom) → retirés. Mêmes règles que `cleanSearch`, sauf les contrôles blancs
 * que la recherche retire (règle asymétrique, T14w ; les moitiés d'emoji
 * sont refusées dans un nom).
 *
 * Calculé une fois, au premier usage, à partir des catégories Unicode du
 * moteur JavaScript. Gardé paresseux (T14w) : la boucle sur les ~1,1 million
 * de points de code prend 45 à 60 ms (Node 22, mesuré le 2026-12-02), trop
 * pour la payer au chargement du module dans chaque page et dans le worker.
 */
let nameSearchChars: NameSearchCharacters | undefined;
export function nameSearchCharacters(): NameSearchCharacters {
  if (nameSearchChars) return nameSearchChars;
  let spaces = "";
  let removed = "";
  let blankControls = "";
  let controls = "";
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCodePoint(code);
    if (code !== 0x20 && /\p{Zs}/u.test(char)) spaces += char;
    else if (/[\p{Cf}\p{Zl}\p{Zp}]/u.test(char)) removed += char;
    else if (BLANK_CONTROL.test(char)) blankControls += char;
    else if (code !== 0 && /\p{Cc}/u.test(char)) controls += char;
  }
  nameSearchChars = { spaces, removed, blankControls, controls };
  return nameSearchChars;
}

/**
 * Texte (nom d'un média) sous la forme de la recherche (T14u, T14v, T14w) :
 * mêmes règles que `cleanSearch`, en SQL (sauf les contrôles blancs, lus
 * comme une espace ici et retirés dans la recherche). Espaces de la catégorie Zs et
 * contrôles qui sont des blancs (tabulation, saut de ligne…) → espace
 * ordinaire, invisibles Cf, séparateurs U+2028/U+2029 et autres contrôles
 * retirés (`translate` supprime les caractères sans remplaçant), suites
 * d'espaces ramenées à une seule, puis forme composée NFC (`normalize`,
 * PostgreSQL 13 et plus en base UTF8, et PGlite). Un nom enregistré en forme
 * décomposée (renommage, ancien nom, accent séparé de sa lettre par un
 * invisible retiré) est donc retrouvé par « é » tapé au clavier, et
 * inversement ; un ancien nom avec une tabulation (« Plat⇥du jour », d'avant
 * T14t) par « Plat du jour ». Pas de migration : le nom en base n'est pas
 * modifié, seule la comparaison change.
 */
export function searchableText(text: SQL): SQL {
  const { spaces, removed, blankControls, controls } = nameSearchCharacters();
  const toSpace = spaces + blankControls;
  const translated = sql`translate(${text}, ${toSpace + removed + controls}, ${" ".repeat(Array.from(toSpace).length)})`;
  return sql`normalize(regexp_replace(${translated}, '  +', ' ', 'g'), NFC)`;
}

function searchableName(): SQL {
  return searchableText(sql`${media.name}`);
}

/** Échappe `\`, `%` et `_` pour LIKE (caractère d'échappement par défaut : `\`). */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Média visible dans le périmètre du contexte, sinon NotFoundError.
 * `lock: "update"` (T211) : la ligne est lue sous verrou (`FOR UPDATE`)
 * jusqu'à la fin de la transaction ; sans option, aucun verrou.
 */
export async function findVisibleMedia(
  tx: Executor,
  ctx: AccessContext,
  id: string,
  options: { lock?: "update" } = {},
): Promise<Media> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "média");
  const query = tx
    .select()
    .from(media)
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)));
  const [row] = await (options.lock === "update" ? query.for("update") : query);
  if (!row) throw new NotFoundError("média");
  return row;
}

/**
 * Média que l'on s'apprête à UTILISER (élément d'écran, campagne, diffusion) :
 * visible, et pas en cours de suppression. La ligne est verrouillée en
 * partage (`FOR SHARE`) jusqu'à la fin de la transaction : une demande de
 * suppression concurrente (qui la verrouille en écriture) attend, puis voit
 * la nouvelle utilisation ; inversement, une utilisation qui arrive après la
 * demande lit `deleting_at` déjà renseigné.
 */
export async function findMediaForUse(tx: Executor, ctx: AccessContext, id: string): Promise<Media> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "média");
  const [row] = await tx
    .select()
    .from(media)
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)))
    .for("share");
  if (!row) throw new NotFoundError("média");
  if (row.deletingAt !== null) throw new ValidationError({ key: "mediaError.beingDeleted" });
  return row;
}

/**
 * Endroits où le média est utilisé : écrans (liste de diffusion), campagnes,
 * diffusions express pas encore finies et retirées de Xibo (T112, décision de
 * Mehdi du 2026-12-25, `expressNotRemoved` : en attente, en cours, future,
 * retrait à faire ou en échec, passage peut-être créé). Une diffusion finie
 * et retirée ne bloque plus : sa ligne reste, sans média (« Visuel
 * supprimé »). Vide = supprimable. Utilisable dans une
 * transaction (le worker l'appelle sous verrou).
 * Compte gérant (T15c1, T15c2) : seulement les écrans de ses restaurants, et
 * les campagnes et diffusions entièrement dans ses restaurants ; la demande
 * de suppression vérifie à part qu'il n'y a pas d'autre utilisation.
 */
export async function findMediaUsage(tx: Executor, ctx: AccessContext, id: string): Promise<MediaUsage[]> {
  const scope = resolveScope(ctx);
  const existing = await findVisibleMedia(tx, ctx, id);
  const screenRows = await tx
    .selectDistinct({ id: screens.id, name: screens.name })
    .from(screenItems)
    .innerJoin(screens, eq(screens.id, screenItems.screenId))
    .where(and(eq(screenItems.mediaId, existing.id), screenScopeCondition(scope)))
    .orderBy(asc(screens.name), asc(screens.id));
  const campaignRows = await tx
    .selectDistinct({ id: campaigns.id, name: campaigns.name })
    .from(campaignMedia)
    .innerJoin(campaigns, eq(campaigns.id, campaignMedia.campaignId))
    .where(
      and(
        eq(campaignMedia.mediaId, existing.id),
        scopeCondition(scope, campaigns.clientId),
        campaignVisibleCondition(tx, scope),
        campaignEditableCondition(tx, scope),
      ),
    )
    .orderBy(asc(campaigns.name), asc(campaigns.id));
  const expressRows = await tx
    .select({
      id: expressBroadcasts.id,
      startsAt: expressBroadcasts.startsAt,
      endsAt: expressBroadcasts.endsAt,
      status: expressBroadcasts.status,
    })
    .from(expressBroadcasts)
    .where(
      and(
        eq(expressBroadcasts.mediaId, existing.id),
        scopeCondition(scope, expressBroadcasts.clientId),
        expressNotRemoved,
        broadcastVisibleCondition(tx, scope),
        broadcastEditableCondition(tx, scope),
      ),
    )
    .orderBy(asc(expressBroadcasts.startsAt), asc(expressBroadcasts.id));
  return [
    ...screenRows.map((r) => ({ kind: "screen" as const, ...r })),
    ...campaignRows.map((r) => ({ kind: "campaign" as const, ...r })),
    ...expressRows.map((r) => ({ kind: "express" as const, ...r })),
  ];
}

/**
 * Sous verrou (`FOR UPDATE`) : contrôle d'usage puis, si le média n'est
 * utilisé nulle part, état « en cours de suppression » (`deleting_at`).
 */
async function lockAndMarkDeleting(
  tx: Executor,
  ctx: AccessContext,
  id: string,
): Promise<{ row: Media; usage: MediaUsage[] }> {
  const scope = resolveScope(ctx);
  assertIdentifier(id, "média");
  const [row] = await tx
    .select()
    .from(media)
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)))
    .for("update");
  if (!row) throw new NotFoundError("média");
  const usage = await findMediaUsage(tx, ctx, id);
  if (isRestricted(scope)) {
    // Toutes les utilisations chez ce client (mêmes données que pour le
    // franchisé) : s'il y en a hors de ses restaurants, refus sans les nommer.
    const wholeClient: AccessContext = { userId: ctx.userId, role: ctx.role, clientId: ctx.clientId };
    const all = await findMediaUsage(tx, wholeClient, id);
    if (all.length > usage.length) throw new ValidationError({ key: "mediaError.usedElsewhere" });
  }
  if (usage.length > 0 || row.deletingAt !== null) return { row, usage };
  await tx
    .update(media)
    .set({ deletingAt: new Date() })
    .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)));
  await writeAudit(tx, ctx, {
    action: "media.delete_requested",
    targetType: "media",
    targetId: id,
    clientId: row.clientId,
    details: { name: row.name },
  });
  return { row, usage };
}

/** Crée la ligne d'un média dans une transaction en cours, avec les contrôles de la garde et l'audit. */
async function insertMedia(tx: Executor, ctx: AccessContext, input: MediaCreate): Promise<Media> {
  const scope = resolveScope(ctx);
  assertOnlyFields(input, allowedFields(ctx, ["clientId", "name", "type", "sizeBytes", "mimeType"], SYSTEM_FIELDS));
  assertNoForbiddenCharacters(input, MEDIA_TEXT_ERRORS);
  const clientId = ownerForCreate(scope, input.clientId, { nullable: false })!;
  if (!Object.hasOwn(MIME_KIND, input.mimeType) || MIME_KIND[input.mimeType] !== input.type) {
    throw new ValidationError("Format de média non pris en charge.");
  }
  const [row] = await tx.insert(media).values({ ...input, clientId }).returning();
  await writeAudit(tx, ctx, {
    action: "media.create",
    targetType: "media",
    targetId: row!.id,
    clientId,
    details: { name: row!.name, type: row!.type },
  });
  return row!;
}

export function mediaRepository(db: Database) {
  return {
    /**
     * Médias du périmètre, les plus récents d'abord. `search` : partie du nom,
     * sans tenir compte des majuscules (les caractères spéciaux de LIKE sont
     * pris au pied de la lettre).
     */
    /**
     * Médias du périmètre. `ids` : seulement ces médias (toujours dans le
     * périmètre : un identifiant d'un autre client est simplement ignoré).
     * `deletingOnly` (T14h) : seulement les médias « en cours de suppression »
     * (`deleting_at` non nul), filtrés par la base.
     */
    async list(
      ctx: AccessContext,
      options: { search?: string; ids?: readonly string[]; deletingOnly?: boolean } = {},
    ): Promise<Media[]> {
      const scope = resolveScope(ctx);
      const search = cleanSearch(options.search);
      if (options.ids !== undefined && options.ids.length === 0) return [];
      for (const id of options.ids ?? []) assertIdentifier(id, "média");
      return db
        .select()
        .from(media)
        .where(
          and(
            scopeCondition(scope, media.clientId),
            search ? ilike(searchableName(), `%${escapeLike(search)}%`) : undefined,
            options.ids ? inArray(media.id, [...new Set(options.ids)]) : undefined,
            options.deletingOnly === true ? isNotNull(media.deletingAt) : undefined,
          ),
        )
        .orderBy(desc(media.createdAt), asc(media.id));
    },

    get(ctx: AccessContext, id: string): Promise<Media> {
      return findVisibleMedia(db, ctx, id);
    },

    /** Ligne seule, sans tâche d'envoi : pour un vrai envoi, `createWithUpload` (sinon le média reste bloqué, T83b). */
    create(ctx: AccessContext, input: MediaCreate): Promise<Media> {
      return db.transaction((tx) => insertMedia(tx, ctx, input));
    },

    /**
     * Envoi d'un fichier (T83b) : la ligne et sa tâche `upload_media`, ensemble
     * ou pas du tout. `placeFile` range le fichier en dernier, juste avant la
     * validation : la tâche n'est visible du worker qu'une fois le fichier en
     * place, et s'il échoue rien n'est enregistré.
     */
    createWithUpload(
      ctx: AccessContext,
      input: MediaCreate,
      placeFile: (created: { media: Media; job: Job }) => Promise<void>,
    ): Promise<{ media: Media; job: Job }> {
      return db.transaction(async (tx) => {
        const row = await insertMedia(tx, ctx, input);
        const job = await insertJob(tx, ctx, { type: "upload_media", clientId: row.clientId, payload: { mediaId: row.id } });
        const created = { media: row, job };
        await placeFile(created);
        return created;
      });
    },

    async update(ctx: AccessContext, id: string, patch: MediaUpdate): Promise<Media> {
      return db.transaction(async (tx) => {
        const existing = await findVisibleMedia(tx, ctx, id);
        assertOnlyFields(patch, allowedFields(ctx, ["name"], SYSTEM_FIELDS));
        assertNoForbiddenCharacters(patch, MEDIA_TEXT_ERRORS);
        const row = firstOrNotFound(
          await tx
            .update(media)
            .set(patch)
            .where(and(eq(media.id, id), scopeCondition(resolveScope(ctx), media.clientId)))
            .returning(),
          "média",
        );
        await writeAudit(tx, ctx, {
          action: "media.update",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { ...patch },
        });
        return row;
      });
    },

    /** Endroits où le média est utilisé (voir `findMediaUsage`). Vide = supprimable. */
    usage(ctx: AccessContext, id: string): Promise<MediaUsage[]> {
      return findMediaUsage(db, ctx, id);
    },

    /**
     * Demande de suppression complète, en UNE transaction : contrôle d'usage
     * sous verrou, état « en cours de suppression » et création de la tâche
     * `delete_media`. Si la tâche ne peut pas être créée (une autre tâche est
     * active sur ce média : index unique), rien n'est écrit, donc rien à
     * annuler. Renvoie les endroits d'utilisation (et pas de tâche) s'il y en a.
     * Média déjà envoyé : sa tâche de vignette éventuelle est retirée (T75b).
     */
    async requestDeletion(ctx: AccessContext, id: string): Promise<{ usage: MediaUsage[]; job: Job | null }> {
      return db.transaction(async (tx) => {
        const { row, usage } = await lockAndMarkDeleting(tx, ctx, id);
        if (usage.length > 0) return { usage, job: null };
        if (row.xiboMediaId !== null) await dropActiveThumbnailRetry(tx, row.clientId, row.id);
        const job = await insertJob(tx, ctx, {
          type: "delete_media",
          clientId: row.clientId,
          payload: { mediaId: row.id },
        });
        return { usage, job };
      });
    },

    /**
     * Lève l'état « en cours de suppression ». Réservé à l'équipe Tevee hors de
     * l'espace d'un client (le worker, lui, écrit en accès système), et refusé
     * tant qu'une tâche de suppression est active pour ce média : seule la
     * tâche sait si Xibo a déjà effacé le média.
     * Dans la même transaction : les tâches de suppression en échec sont
     * marquées débloquées (T14h) et leurs alertes ouvertes sont fermées
     * (T14i), datées de `now` (horloge injectable, maintenant par défaut).
     */
    async unmarkDeleting(ctx: AccessContext, id: string, now: Date = new Date()): Promise<void> {
      await db.transaction(async (tx) => {
        const scope = resolveScope(ctx);
        assertIdentifier(id, "média");
        const [existing] = await tx
          .select()
          .from(media)
          .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)))
          .for("update");
        if (!existing) throw new NotFoundError("média");
        requireGlobalAdmin(ctx);
        if (await hasActiveDeleteMediaJob(tx, existing.clientId, existing.id)) {
          throw new ValidationError(
            "Une tâche de suppression de ce média est en cours\u00a0: attendez qu'elle soit terminée.",
          );
        }
        if (existing.deletingAt === null) return;
        await tx
          .update(media)
          .set({ deletingAt: null })
          .where(and(eq(media.id, id), scopeCondition(scope, media.clientId)));
        // La suppression échouée ne s'affiche plus chez le commerçant (T14h).
        await markDeleteMediaJobsUnblocked(tx, existing.clientId, existing.id, now);
        // Et l'alerte « tâche en échec » de ces suppressions est fermée (T14i).
        await resolveUnblockedDeleteMediaAlerts(tx, existing.clientId, existing.id, now, ctx.userId);
        await writeAudit(tx, ctx, {
          action: "media.delete_cancelled",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name },
        });
      });
    },

    /**
     * Suppression de la ligne seule (rien dans Xibo). Ligne lue sous verrou
     * (`FOR UPDATE`), puis refusée :
     *   - tant que le média, ou sa version longue (T19a), est dans la
     *     médiathèque Xibo (`xiboMediaId` / `loopXiboMediaId` : il faut
     *     d'abord l'y supprimer ; « pas encore retiré des écrans ») ;
     *   - par le code, s'il sert à une diffusion express pas encore finie et
     *     retirée de Xibo (`expressNotRemoved`, T112 : la clé des diffusions ne
     *     retient plus le média, `ON DELETE SET NULL`) ;
     *   - par la base (clé étrangère), s'il est encore sur un écran ou dans une
     *     campagne.
     * T161 : les deux numéros Xibo sont lus sur la ligne verrouillée (avant,
     * ils l'étaient juste avant le verrou : une version longue enregistrée
     * entre les deux pouvait rester dans Xibo sans plus être connue).
     * T211 : lecture par la garde commune (`findVisibleMedia` sous verrou) ;
     * refus sans jargon (`mediaError.notYetRemoved`).
     */
    async delete(ctx: AccessContext, id: string): Promise<void> {
      await db.transaction(async (tx) => {
        const existing = await findVisibleMedia(tx, ctx, id, { lock: "update" });
        // T112 : sous verrou, une diffusion pas encore finie et retirée de Xibo refuse
        // la suppression (n'importe quel restaurant du client ; aucun endroit nommé).
        const [live] = await tx
          .select({ id: expressBroadcasts.id })
          .from(expressBroadcasts)
          .where(and(eq(expressBroadcasts.mediaId, existing.id), expressNotRemoved))
          .limit(1);
        if (live) throw new ValidationError({ key: "mediaError.stillUsed" });
        // T19a : sa version longue (vidéo répétée) aussi doit d'abord être retirée de Xibo.
        if (existing.xiboMediaId !== null || existing.loopXiboMediaId !== null) {
          throw new ValidationError({ key: "mediaError.notYetRemoved" });
        }
        firstOrNotFound(
          await tx
            .delete(media)
            .where(and(eq(media.id, id), scopeCondition(resolveScope(ctx), media.clientId)))
            .returning(),
          "média",
        );
        await writeAudit(tx, ctx, {
          action: "media.delete",
          targetType: "media",
          targetId: id,
          clientId: existing.clientId,
          details: { name: existing.name },
        });
      });
    },
  };
}
