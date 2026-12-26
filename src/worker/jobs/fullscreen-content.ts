// T22 : contenu PLEIN ÉCRAN d'une diffusion express ou d'un design de campagne,
// construit comme la liste d'un écran (méthode qui s'affiche en plein écran
// sur le vrai Xibo 4.5.6) :
//   1. une playlist dédiée, au nom stable, rangée dans le dossier du client,
//      qui contient le média et lui seul (durée : celle du média dans Xibo,
//      comme le faisait le layout `type=media` : vidéo = sa durée, image =
//      durée par défaut de la médiathèque) ;
//   2. un layout créé par `POST /layout/fullscreen` avec `type=playlist`
//      (zone pleine page), renommé au même nom stable, publié.
//
// Pourquoi pas `type=media` : sur le vrai Xibo 4.5.6, un layout créé avec
// `type=media` montre la vidéo « en petit, au centre » (zone à la taille du
// média, hypothèse), alors que `type=playlist` couvre toute la page.
//
// RETROUVER SANS GET /layout : Xibo cache les layouts plein écran de
// `GET /layout`, même filtré par `layoutId` (constat T23) : ce module ne
// l'appelle JAMAIS. La playlist est retrouvée par son nom exact dans le
// dossier du client (`GET /playlist`), et son layout par le rapport
// d'utilisation de la playlist (`GET /playlist/usage/layouts/{playlistId}`,
// comme la préparation d'un écran depuis T17) : nom, campagne, état de
// publication et dossier sont lus sur la ligne du rapport. Une réponse perdue
// (création de la playlist, ajout du média, création du layout, publication)
// est donc reprise au passage suivant, sans doublon.
//
// T20 : le média est vérifié (« en cours de conversion ») avant d'être ajouté à
// la playlist, et toute action qui l'utilise passe par `usingMedia`.
//
// ISOLATION (T22 tour 2) : une ligne du rapport d'utilisation n'est jamais
// prise sans vérification. On n'agit (réutiliser, renommer, déplacer,
// supprimer, retirer des événements) que sur un layout « à nous » : nom
// attendu (exact, ou suivi de « - » : variantes au même identifiant) ET
// dossier du client s'il est indiqué — ou layout créé par cette même tâche
// (identifiant gardé dans son payload, pour reprendre un layout dont le
// renommage n'a pas abouti). Toute autre ligne est ignorée et notée dans le
// journal du worker.
import { eq, sql } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import {
  XiboNotFoundError,
  XiboUnexpectedResponseError,
  XiboValidationError,
  type XiboClient,
  type XiboLayout,
  type XiboLayoutUsage,
  type XiboPlaylist,
  type XiboWidget,
} from "@/server/xibo";
import { logError, logValue } from "../log-text";
import { assertMediaReady, usingMedia, type MediaReadyMessages } from "./media-ready";
import type { JobRun } from "./runner";

/** Clé du payload : layouts créés par la tâche (`POST /layout/fullscreen`), même avant leur renommage. */
export const CREATED_LAYOUTS_KEY = "createdLayoutIds";

/** Identifiants des layouts créés par cette tâche lors d'un essai précédent. */
export function createdLayoutIds(run: JobRun): Set<number> {
  const stored = run.job.payload[CREATED_LAYOUTS_KEY];
  return new Set(Array.isArray(stored) ? stored.filter((id): id is number => Number.isInteger(id) && (id as number) > 0) : []);
}

/** Garde l'identifiant d'un layout créé par la tâche (fusion JSON, comme les autres compteurs du payload). */
export async function rememberCreatedLayout(run: JobRun, layoutId: number): Promise<void> {
  const current = sql`(CASE WHEN jsonb_typeof(${jobs.payload} -> ${CREATED_LAYOUTS_KEY}::text) = 'array' THEN ${jobs.payload} -> ${CREATED_LAYOUTS_KEY}::text ELSE '[]'::jsonb END)`;
  await run.deps.db
    .update(jobs)
    .set({
      payload: sql`${jobs.payload} || jsonb_build_object(${CREATED_LAYOUTS_KEY}::text, ${current} || to_jsonb(${layoutId}::int))`,
    })
    .where(eq(jobs.id, run.job.id));
}

/** Ce qui fait qu'un layout est « à nous ». */
export interface Ownership {
  /** Dossier Xibo du client. */
  folderId: number;
  /** Nom attendu pour une ligne DANS le dossier du client (voir `named` et `prefixed`). */
  matches: (layoutName: string) => boolean;
  /**
   * Nom EXACT exigé pour une ligne SANS dossier (voir `exactly`) : sans preuve
   * de dossier, un nom seulement approchant ne suffit jamais.
   */
  exact: (layoutName: string, layoutId: number) => boolean;
  /** Layouts créés par cette tâche (acceptés quel que soit leur nom). */
  createdIds?: ReadonlySet<number>;
  /** Journal du worker (ligne ignorée). */
  warn: (message: string) => void;
}

/** Nom exact, ou nom suivi de « - » (ex. `-ancien-<id>`, nom de repli `-<layoutId>`). */
export const named = (name: string) => (n: string) => n === name || n.startsWith(`${name}-`);
/** Préfixe d'objets (ménage des campagnes : `tevee-campagne-<uuid>-`). */
export const prefixed = (prefix: string) => (n: string) => n.startsWith(prefix);
/** Nom exact : le nom stable, ou le nom de repli `<nom>-<layoutId>` de CETTE ligne (voir `renameLayout`). */
export const exactly = (name: string) => (n: string, layoutId: number) => n === name || n === `${name}-${layoutId}`;

/**
 * Le layout est-il à nous (voir l'en-tête) ? Créé par cette tâche ; sinon
 * dans le dossier du client avec le nom attendu ; sinon, ligne SANS dossier,
 * seulement avec le nom exact.
 */
export function isOurLayout(row: XiboLayoutUsage, o: Ownership): boolean {
  if (o.createdIds?.has(row.layoutId)) return true;
  if (typeof row.layout !== "string") return false;
  if (row.folderId === undefined) return o.exact(row.layout, row.layoutId);
  return Number(row.folderId) === o.folderId && o.matches(row.layout);
}

export async function ignoreNotFound(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof XiboNotFoundError)) throw error;
  }
}

const byId = <T>(items: T[], id: (item: T) => number): T[] => [...items].sort((a, b) => id(a) - id(b));

const widgetHasMedia = (w: XiboWidget, xiboMediaId: number) =>
  Array.isArray(w.mediaIds) && w.mediaIds.map(Number).includes(xiboMediaId);

/**
 * Publie un layout encore brouillon ; renvoie le layout publié (Xibo peut
 * changer son identifiant). « Pas un brouillon » (publication faite, réponse
 * perdue) : l'état est relu sur le rapport d'utilisation de la playlist
 * `playlistId` qu'il diffuse (T23 : jamais par `GET /layout`, qui le cache).
 */
export async function publishIfDraft(xibo: XiboClient, layout: XiboLayout, playlistId: number): Promise<XiboLayout> {
  if (Number(layout.publishedStatusId) === 1) return layout;
  try {
    const published = await xibo.publishLayout(layout.layoutId);
    return { ...layout, ...published, campaignId: published.campaignId ?? layout.campaignId };
  } catch (error) {
    if (!(error instanceof XiboValidationError)) throw error;
    const current = (await xibo.listLayoutsUsingPlaylist(playlistId)).find((l) => Number(l.layoutId) === layout.layoutId);
    if (Number(current?.publishedStatusId) !== 1) throw error;
    return { ...layout, publishedStatusId: 1 };
  }
}

/**
 * Playlists du dossier du client dont le nom vérifie `match`, la plus ancienne
 * d'abord. `filter` : filtre partiel envoyé à Xibo (nom exact ou préfixe).
 * Une playlist d'un autre dossier n'est jamais retenue.
 */
export async function findDedicatedPlaylists(
  xibo: XiboClient,
  folderId: number,
  filter: string,
  match: (name: string) => boolean,
): Promise<XiboPlaylist[]> {
  const found = await xibo.listPlaylists({ name: filter, folderId, withWidgets: true });
  return byId(
    found.filter((p) => match(p.name) && (p.folderId === undefined || Number(p.folderId) === folderId)),
    (p) => p.playlistId,
  );
}

/**
 * Layouts À NOUS qui diffusent la playlist (rapport d'utilisation) ; playlist
 * disparue → aucun. Toute ligne qui n'est pas à nous est ignorée et notée,
 * y compris une ligne sans nom (sauf layout créé par cette tâche) : elle n'est
 * pas relue par `GET /layout`, qui cache les layouts plein écran (T23).
 */
export async function layoutsOfPlaylist(xibo: XiboClient, playlistId: number, o: Ownership): Promise<XiboLayoutUsage[]> {
  let rows: XiboLayoutUsage[];
  try {
    rows = byId(await xibo.listLayoutsUsingPlaylist(playlistId), (l) => l.layoutId);
  } catch (error) {
    if (error instanceof XiboNotFoundError) return [];
    throw error;
  }
  const ours: XiboLayoutUsage[] = [];
  for (const row of rows) {
    if (isOurLayout(row, o)) {
      ours.push(row);
    } else {
      o.warn(
        `layout n° ${row.layoutId} (« ${logValue(row.layout ?? "?")} », dossier ${logValue(row.folderId ?? "?")}) listé par le rapport d'utilisation de la playlist n° ${playlistId}\u00a0: pas à nous, ignoré.`,
      );
    }
  }
  return ours;
}

/**
 * Ligne du rapport d'utilisation → layout complet (campagne propre et état de
 * publication). Si le rapport ne les donne pas : erreur (réessayable) plutôt
 * qu'une mise en page dont on ne sait rien, et jamais de relecture par
 * `GET /layout`, qui cache les layouts plein écran (T23). Aussi utilisé par la
 * préparation des écrans.
 */
export function layoutFromUsage(row: XiboLayoutUsage): XiboLayout {
  if (row.campaignId !== undefined && row.publishedStatusId !== undefined) {
    return {
      layoutId: row.layoutId,
      campaignId: row.campaignId,
      layout: row.layout ?? "",
      publishedStatusId: row.publishedStatusId,
      ...(row.folderId !== undefined ? { folderId: row.folderId } : {}),
    };
  }
  throw new XiboUnexpectedResponseError(
    `Réponse inattendue de Xibo pour GET /playlist/usage/layouts/{playlistId}\u00a0: campagne ou état de publication du layout n° ${row.layoutId} absent.`,
    { operation: "GET /playlist/usage/layouts/{playlistId}" },
  );
}

/** Contenu plein écran prêt à être planifié. */
export interface FullscreenContent {
  playlist: XiboPlaylist;
  layout: XiboLayout;
}

/**
 * Trouve ou construit le contenu plein écran `name` du média `xiboMediaId`
 * dans le dossier `folderId` du client : playlist dédiée (média seul), layout
 * `type=playlist` au même nom, publié. Idempotent : chaque objet est cherché
 * avant d'être créé.
 */
export async function ensureFullscreenContent(
  xibo: XiboClient,
  input: {
    folderId: number;
    name: string;
    xiboMediaId: number;
    messages: Pick<MediaReadyMessages, "tooLarge">;
    /** Layouts créés par cette tâche lors d'un essai précédent. */
    createdIds?: ReadonlySet<number>;
    /** Appelé dès qu'un layout est créé (avant son renommage). */
    onLayoutCreated?: (layoutId: number) => Promise<void>;
    warn: (message: string) => void;
  },
): Promise<FullscreenContent> {
  const { folderId, name, xiboMediaId, messages } = input;
  const ownership: Ownership = { folderId, matches: named(name), exact: exactly(name), createdIds: input.createdIds, warn: input.warn };

  // 1. Playlist dédiée (retrouvée par son nom exact si sa création a eu une réponse perdue).
  const [found] = await findDedicatedPlaylists(xibo, folderId, name, (n) => n === name);
  const playlist = found ?? (await xibo.createPlaylist({ name, folderId }));

  // 2. Le média, seul (un ajout dont la réponse s'est perdue est retrouvé ici).
  //    T19b1 : le nouveau média est AJOUTÉ AVANT le retrait des anciens widgets :
  //    un refus ou une panne de Xibo pendant l'ajout laisse l'ancien contenu à
  //    l'écran (jamais de playlist vide). Les anciens widgets (lus avant l'ajout)
  //    sont retirés ensuite ; un retrait interrompu est repris au passage
  //    suivant (le widget du média est retrouvé, les autres retirés).
  const widgets = byId(playlist.widgets ?? [], (w) => w.displayOrder);
  const kept = widgets.find((w) => widgetHasMedia(w, xiboMediaId));
  if (!kept) {
    // T20 : Xibo refuse un média pas encore converti (attente, voir media-ready.ts).
    await assertMediaReady(xibo, xiboMediaId, messages);
    await usingMedia(xibo, xiboMediaId, messages, () => xibo.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [xiboMediaId] }));
  }
  for (const w of widgets) {
    if (w !== kept) await ignoreNotFound(() => xibo.deleteWidget(w.widgetId));
  }

  // 3. Layout plein écran de la playlist (retrouvé par le rapport d'utilisation).
  //    Seulement un layout à nous ; sinon un nouveau est créé (jamais celui d'un autre).
  const rows = await layoutsOfPlaylist(xibo, playlist.playlistId, ownership);
  const row = rows.find((r) => r.publishedStatusId === 1) ?? rows[0];
  let layout: XiboLayout;
  if (row) {
    layout = layoutFromUsage(row);
  } else {
    layout = await usingMedia(xibo, xiboMediaId, messages, () =>
      xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist", backgroundColor: "#000000" }),
    );
    await input.onLayoutCreated?.(layout.layoutId);
  }
  // Renommé et rangé dans le dossier du client : toujours après la création
  // (nom et dossier choisis par Xibo), ensuite seulement s'ils ne conviennent plus.
  if (!row || !named(name)(layout.layout) || (layout.folderId !== undefined && Number(layout.folderId) !== folderId)) {
    layout = await renameLayout(xibo, layout, name, folderId, input.warn);
  }
  const draft = layout;
  layout = await usingMedia(xibo, xiboMediaId, messages, () => publishIfDraft(xibo, draft, playlist.playlistId));
  return { playlist, layout };
}

/**
 * Donne au layout le nom `name` dans le dossier du client. Si Xibo refuse
 * (nom déjà pris, ex. un ancien layout pas encore renommé), nom de repli
 * `<name>-<layoutId>` (toujours reconnu comme à nous) : jamais d'échec en boucle.
 */
async function renameLayout(
  xibo: XiboClient,
  layout: XiboLayout,
  name: string,
  folderId: number,
  warn: (message: string) => void,
): Promise<XiboLayout> {
  try {
    await xibo.editLayout(layout.layoutId, { name, folderId });
    return { ...layout, layout: name, folderId };
  } catch (error) {
    if (!(error instanceof XiboValidationError)) throw error;
    const fallback = `${name}-${layout.layoutId}`;
    warn(`layout n° ${layout.layoutId}\u00a0: nom « ${name} » refusé par Xibo (${logError(error)})\u00a0; nom de repli « ${fallback} ».`);
    await xibo.editLayout(layout.layoutId, { name: fallback, folderId });
    return { ...layout, layout: fallback, folderId };
  }
}

/** Nom donné à un ancien layout avant de nommer le nouveau (Xibo refuse sans doute deux layouts du même nom). */
export const legacyPrefix = (name: string) => `${name}-ancien-`;
export const legacyName = (name: string, layoutId: number) => `${legacyPrefix(name)}${layoutId}`;

/**
 * Anciens layouts `type=media` (avant T22) nommés exactement `name` (ou déjà
 * renommés `name-ancien-<id>`), dans le dossier du client s'il est indiqué :
 * par le rapport d'utilisation du média (T23 : jamais par `GET /layout`, qui
 * cache les layouts plein écran, même filtré par nom). Jamais un
 * layout de `exclude` (layouts de la nouvelle forme) ni un layout dont la
 * campagne propre est dans `excludeCampaignIds` (layout courant). Le rapport du média est
 * une aide : s'il échoue (forme inattendue, média disparu), on continue sans
 * lui et on le note dans le journal du worker.
 */
export async function findLegacyLayouts(
  xibo: XiboClient,
  input: {
    name: string;
    folderId: number | null;
    xiboMediaId: number | null;
    exclude: ReadonlySet<number>;
    excludeCampaignIds?: ReadonlySet<number>;
    warn: (message: string) => void;
  },
): Promise<XiboLayoutUsage[]> {
  const { name, folderId, xiboMediaId, exclude } = input;
  const found = new Map<number, XiboLayoutUsage>();
  // Dans le dossier du client : `name` ou `name-ancien-…`. Sans dossier (ligne
  // sans `folderId`, ou client sans dossier) : nom EXACT seulement, `name` ou
  // `name-ancien-<layoutId de cette ligne>`. Une ligne d'un autre dossier : jamais.
  const exactName = (l: XiboLayoutUsage) => l.layout === name || l.layout === legacyName(name, l.layoutId);
  const keep = (l: XiboLayoutUsage) =>
    typeof l.layout === "string" &&
    !exclude.has(l.layoutId) &&
    (l.campaignId === undefined || !input.excludeCampaignIds?.has(Number(l.campaignId))) &&
    (l.folderId === undefined
      ? exactName(l)
      : folderId !== null && Number(l.folderId) === folderId && (l.layout === name || l.layout.startsWith(legacyPrefix(name))));
  const consider = (l: XiboLayoutUsage) => {
    if (found.has(l.layoutId) || exclude.has(l.layoutId)) return;
    if (keep(l)) {
      found.set(l.layoutId, l);
    } else if (typeof l.layout === "string" && l.layout.startsWith(name)) {
      input.warn(
        `layout n° ${l.layoutId} (« ${logValue(l.layout)} », dossier ${logValue(l.folderId ?? "?")}) au nom proche d'un ancien layout « ${name} »\u00a0: pas à nous, ignoré.`,
      );
    }
  };
  if (xiboMediaId !== null) {
    try {
      for (const l of await xibo.listLayoutsUsingMedia(xiboMediaId)) consider(l);
    } catch (error) {
      if (!(error instanceof XiboNotFoundError || error instanceof XiboUnexpectedResponseError)) throw error;
      input.warn(
        `anciens layouts « ${name} » non recherchés par le média Xibo n° ${xiboMediaId} (${logError(error)})\u00a0; ils ne sont pas retirés.`,
      );
    }
  }
  return byId([...found.values()], (l) => l.layoutId);
}
