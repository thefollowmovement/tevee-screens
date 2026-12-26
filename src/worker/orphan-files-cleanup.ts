// Nettoyage des fichiers orphelins du stockage (T35). Les fichiers des
// médias (`media/<uuid>.<ext>`), les vignettes (`thumbnails/<uuid>.jpg`) et
// les captures d'écran (`screenshots/<uuid>.<ext>`) sont référencés par la
// base. Un arrêt brutal ou une suppression ratée (entre l'écriture en base et
// l'effacement du fichier, ou un fichier écrit puis une écriture en base
// échouée) peut laisser un fichier que plus rien ne référence : le disque se
// remplirait pour toujours. Le worker les supprime ici, quand ils sont assez
// vieux pour qu'aucune écriture en cours ne puisse encore les enregistrer.
//
// Même modèle et mêmes précautions que T14g (`incoming-cleanup.ts`) :
// fichiers ORDINAIRES seulement, au nom exact généré par le serveur, jamais de
// lien symbolique (ni le lien, ni sa cible), pas de sous-dossier, rien hors de
// STORAGE_DIR, `media/incoming` jamais touché (voir T14g).
//
// Référencé = (tous clients confondus, quel que soit l'état du média, du
// client ou de l'écran) :
// - `media/<id>.<ext>` : une ligne `media` d'identifiant `<id>` existe (quelle
//   que soit l'extension : voir docs/decisions.md, T35) ;
// - `thumbnails/…` et `screenshots/…` : le chemin figure dans
//   `media.thumbnail_path` ou `screens.last_screenshot_path`.
// La base est lue APRÈS la liste des fichiers candidats : un fichier écrit
// puis enregistré pendant le parcours est vu comme référencé. Lecture en
// échec → aucune suppression pour ce passage.
//
// Garde-fous supplémentaires :
// - base vide (aucun média ET aucun écran attribué à un client) alors qu'il y
//   a des candidats : le worker pointe sans doute vers une autre base
//   (DATABASE_URL erroné, base restaurée vide) → rien n'est supprimé,
//   avertissement au journal. Les écrans sans client ne comptent pas : la
//   synchro (`sync.ts`) les crée depuis Xibo avant ce nettoyage, même dans une
//   base vide ;
// - juste avant chaque suppression, le dossier du fichier est revérifié (vrai
//   dossier, même chemin réel qu'avant la liste) : s'il a été remplacé par un
//   lien entre-temps, rien n'y est supprimé (compté en `failed`).
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { inArray, isNotNull } from "drizzle-orm";
import type { Database } from "@/server/db";
import { media as mediaTable, screens } from "@/server/db/schema";
import { isMediaFilePath, isScreenshotPath, isThumbnailPath, resolveInStorage } from "@/server/storage";
import type { WorkerDeps } from "./deps";
import { isNotFound, isRealDirectory } from "./fs-checks";
import { logNamedError } from "./log-text";

/**
 * Âge minimal (date de modification) d'un fichier non référencé avant
 * suppression : 7 jours. Tout fichier enregistré en base est écrit juste
 * avant (réception d'un envoi, recompression, vignette, capture : quelques
 * minutes au plus, bornées par le bail d'une tâche). 7 jours laissent une
 * très large marge (worker arrêté un week-end, horloge décalée, tâche reprise
 * plus tard) pour un coût disque borné.
 */
export const ORPHAN_FILE_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** Fréquence du nettoyage par la boucle du worker : au démarrage, puis au plus une fois par heure. */
export const ORPHAN_CLEANUP_INTERVAL_MS = 3_600_000;

/** Nombre maximal de valeurs par requête de vérification (lots bornés). */
export const ORPHAN_QUERY_BATCH = 500;

/** Dossiers parcourus (directement, sans récursion). `media/incoming` n'est jamais touché ici. */
const FOLDERS = ["media", "thumbnails", "screenshots"] as const;
type Folder = (typeof FOLDERS)[number];

const MATCHES: Record<Folder, (relative: string) => boolean> = {
  media: isMediaFilePath,
  thumbnails: isThumbnailPath,
  screenshots: isScreenshotPath,
};

export interface OrphanCleanupResult {
  /** Fichiers orphelins supprimés. */
  removed: number;
  /**
   * Fichiers qu'on n'a pas pu examiner ou supprimer (droits…, dossier remplacé
   * par un lien pendant le passage) ; les autres sont traités.
   */
  failed: number;
  /**
   * Présent (`true`) seulement si le passage a été ignoré parce que la base ne
   * contient aucun média ni aucun écran attribué à un client alors qu'il y
   * avait des candidats.
   */
  skippedEmptyDatabase?: true;
}

/** Opérations disque remplaçables dans les tests (simuler une erreur sur un fichier). */
export interface OrphanCleanupFs {
  unlink: (file: string) => Promise<void>;
}

/** Lecture des références en base (remplaçable dans les tests : base en échec, écriture pendant le parcours). */
export interface OrphanReferences {
  /** Identifiants de médias existants parmi `ids`. */
  existingMediaIds: (db: Database, ids: string[]) => Promise<Set<string>>;
  /** Chemins référencés (vignette d'un média ou capture d'un écran) parmi `paths`. */
  referencedPaths: (db: Database, paths: string[]) => Promise<Set<string>>;
  /**
   * La base contient-elle au moins un média ou au moins un écran attribué à
   * un client ? Absent : lecture réelle (`databaseReferences.isDatabasePopulated`).
   */
  isDatabasePopulated?: (db: Database) => Promise<boolean>;
}

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

/**
 * Au moins un média (quel que soit son état) ou au moins un écran attribué à
 * un client (`client_id` renseigné), tous clients confondus ? Les écrans sans
 * client ne comptent pas : la synchro les crée depuis Xibo au premier tour de
 * la boucle, avant ce nettoyage, même dans une base vide (voir
 * docs/decisions.md, T35).
 */
async function databaseIsPopulated(db: Database): Promise<boolean> {
  // Comptage simple (tables de taille modeste) ; `$count` fonctionne avec les
  // deux pilotes (PGlite et PostgreSQL).
  if ((await db.$count(mediaTable)) > 0) return true;
  return (await db.$count(screens, isNotNull(screens.clientId))) > 0;
}

/** Lecture système (le worker n'a pas de contexte client) : tous clients confondus, par lots bornés. */
export const databaseReferences: OrphanReferences = {
  async existingMediaIds(db, ids) {
    const found = new Set<string>();
    for (const batch of chunks(ids, ORPHAN_QUERY_BATCH)) {
      const rows = await db.select({ id: mediaTable.id }).from(mediaTable).where(inArray(mediaTable.id, batch));
      for (const row of rows) found.add(row.id);
    }
    return found;
  },
  async referencedPaths(db, paths) {
    const found = new Set<string>();
    for (const batch of chunks(paths, ORPHAN_QUERY_BATCH)) {
      // Les deux colonnes pour chaque chemin, quel que soit son dossier : prudence.
      const thumbnails = await db
        .select({ path: mediaTable.thumbnailPath })
        .from(mediaTable)
        .where(inArray(mediaTable.thumbnailPath, batch));
      const shots = await db
        .select({ path: screens.lastScreenshotPath })
        .from(screens)
        .where(inArray(screens.lastScreenshotPath, batch));
      for (const row of [...thumbnails, ...shots]) if (row.path !== null) found.add(row.path);
    }
    return found;
  },
  isDatabasePopulated: databaseIsPopulated,
};

interface Candidate {
  folder: Folder;
  /** Chemin relatif à STORAGE_DIR (`media/<uuid>.mp4`…). */
  relative: string;
  full: string;
  /** Dossier du fichier, et son chemin réel vérifié avant la liste (sous STORAGE_DIR). */
  dir: string;
  realDir: string;
}

/** Fichiers candidats d'un dossier : ordinaires, au nom généré par le serveur, assez vieux. */
async function listCandidates(
  storageDir: string,
  realRoot: string,
  folder: Folder,
  limit: number,
  result: OrphanCleanupResult,
): Promise<Candidate[]> {
  const dir = resolveInStorage(storageDir, folder);
  // Le dossier doit être un vrai dossier dans le stockage : un lien
  // symbolique pourrait mener hors du stockage.
  if (!(await isRealDirectory(dir))) return [];
  const realDir = await realpath(dir);
  if (!realDir.startsWith(realRoot + path.sep)) return [];

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const candidates: Candidate[] = [];
  for (const entry of entries) {
    // `withFileTypes` ne suit pas les liens : un lien ou un dossier n'est pas « fichier ».
    if (!entry.isFile()) continue;
    const relative = `${folder}/${entry.name}`;
    if (!MATCHES[folder](relative)) continue;
    const full = path.join(dir, entry.name);
    try {
      const info = await lstat(full);
      if (!info.isFile() || info.mtimeMs >= limit) continue;
      candidates.push({ folder, relative, full, dir, realDir });
    } catch (error) {
      if (isNotFound(error)) continue;
      result.failed += 1;
    }
  }
  return candidates;
}

/** Identifiant du média tiré du nom `media/<uuid>.<ext>` (déjà validé par `isMediaFilePath`). */
const mediaIdOf = (relative: string) => path.posix.basename(relative).split(".")[0]!;

/**
 * Le dossier du candidat est-il toujours le vrai dossier vérifié avant la
 * liste ? (pas remplacé par un lien, même chemin réel). Dossier disparu :
 * l'erreur `ENOENT` est levée (traitée comme un fichier disparu).
 */
async function folderUnchanged(candidate: Candidate): Promise<boolean> {
  if (!(await lstat(candidate.dir)).isDirectory()) return false;
  return (await realpath(candidate.dir)) === candidate.realDir;
}

/**
 * Supprime les fichiers orphelins de `<storageDir>/media`, `thumbnails` et
 * `screenshots`. Dossier absent (ou remplacé par un lien symbolique) : rien.
 * Une erreur sur un fichier n'arrête pas les autres. Lecture de la base en
 * échec : l'erreur est levée AVANT toute suppression (rien n'est supprimé).
 * Base sans aucun média ni aucun écran attribué : rien n'est supprimé
 * (`skippedEmptyDatabase`).
 */
export async function removeOrphanStoredFiles(
  storageDir: string,
  db: Database,
  now: Date,
  options: { maxAgeMs?: number; fs?: OrphanCleanupFs; references?: OrphanReferences } = {},
): Promise<OrphanCleanupResult> {
  const maxAgeMs = options.maxAgeMs ?? ORPHAN_FILE_MAX_AGE_MS;
  const remove = options.fs?.unlink ?? unlink;
  const references = options.references ?? databaseReferences;
  const result: OrphanCleanupResult = { removed: 0, failed: 0 };

  // STORAGE_DIR lui-même peut être un lien (choix de l'exploitant, comme T14g) ;
  // les trois dossiers, eux, doivent être de vrais dossiers sous son chemin réel.
  let realRoot: string;
  try {
    realRoot = await realpath(storageDir);
  } catch (error) {
    if (isNotFound(error)) return result;
    throw error;
  }
  const limit = now.getTime() - maxAgeMs;

  // 1. Liste des candidats (avant toute lecture de la base).
  const candidates: Candidate[] = [];
  for (const folder of FOLDERS) {
    candidates.push(...(await listCandidates(storageDir, realRoot, folder, limit, result)));
  }
  if (candidates.length === 0) return result;

  // 2. Lecture de la base, seulement pour les candidats. Une erreur ici est
  //    levée telle quelle : aucune suppression n'a encore eu lieu.
  const mediaIds = [...new Set(candidates.filter((c) => c.folder === "media").map((c) => mediaIdOf(c.relative)))];
  const otherPaths = candidates.filter((c) => c.folder !== "media").map((c) => c.relative);
  const existingMedia = mediaIds.length > 0 ? await references.existingMediaIds(db, mediaIds) : new Set<string>();
  const referenced = otherPaths.length > 0 ? await references.referencedPaths(db, otherPaths) : new Set<string>();
  // Garde-fou : une base sans aucun média ni aucun écran attribué n'est sans
  // doute pas celle de l'application (DATABASE_URL erroné, base restaurée vide) ; tout
  // serait vu comme orphelin. Rien n'est supprimé. Même lecture « après la
  // liste » : une erreur ici est levée avant toute suppression.
  const isPopulated = references.isDatabasePopulated ?? databaseIsPopulated;
  if (!(await isPopulated(db))) return { ...result, skippedEmptyDatabase: true };

  // 3. Suppression des seuls fichiers que rien ne référence.
  for (const candidate of candidates) {
    const isReferenced =
      candidate.folder === "media" ? existingMedia.has(mediaIdOf(candidate.relative)) : referenced.has(candidate.relative);
    if (isReferenced) continue;
    try {
      // Dossier revérifié juste avant : s'il a été remplacé par un lien
      // (vers l'extérieur ou ailleurs dans le stockage) depuis la liste, rien
      // n'y est supprimé. Il reste une fenêtre de quelques microsecondes entre
      // cette vérification et `unlink` (Node n'a pas d'`unlinkat` relatif à un
      // dossier ouvert) : voir docs/decisions.md, T35.
      if (!(await folderUnchanged(candidate))) {
        result.failed += 1;
        continue;
      }
      // Relu juste avant : le fichier a pu changer (remplacé par un lien, réécrit).
      const info = await lstat(candidate.full);
      if (!info.isFile() || info.mtimeMs >= limit) continue;
      // `unlink` sur un lien ne supprimerait que le lien, jamais sa cible.
      await remove(candidate.full);
      result.removed += 1;
    } catch (error) {
      if (isNotFound(error)) continue; // disparu entre-temps (suppression d'un média)
      result.failed += 1;
    }
  }
  return result;
}

/** Étape de la boucle du worker : nettoie et journalise (rien de visible pour le commerçant). */
export async function cleanOrphanFiles(
  deps: Pick<WorkerDeps, "config" | "db" | "logger" | "now">,
  /** Remplaçables dans les tests seulement (la boucle n'en passe aucune). */
  options: Parameters<typeof removeOrphanStoredFiles>[3] = {},
): Promise<OrphanCleanupResult> {
  try {
    const result = await removeOrphanStoredFiles(deps.config.storageDir, deps.db, deps.now(), options);
    if (result.skippedEmptyDatabase) {
      deps.logger.warn(
        "Nettoyage des fichiers orphelins ignoré\u00a0: la base ne contient aucun média ni aucun écran attribué alors que le stockage contient des fichiers (normal sur une installation neuve)\u00a0; sinon, vérifier DATABASE_URL et STORAGE_DIR.",
      );
    }
    if (result.removed > 0) {
      deps.logger.info(`${result.removed} fichier(s) orphelin(s) du stockage supprimé(s).`);
    }
    if (result.failed > 0) {
      deps.logger.warn(`${result.failed} fichier(s) orphelin(s) du stockage n'ont pas pu être examinés ou supprimés.`);
    }
    return result;
  } catch (error) {
    deps.logger.error(`Nettoyage des fichiers orphelins impossible (aucun fichier supprimé)\u00a0: ${logNamedError(error)}`);
    return { removed: 0, failed: 0 };
  }
}
