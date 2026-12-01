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
// `GET /layout` (constat T23). La playlist est retrouvée par son nom exact
// dans le dossier du client (`GET /playlist`), et son layout par le rapport
// d'utilisation de la playlist (`GET /playlist/usage/layouts/{playlistId}`,
// comme la préparation d'un écran depuis T17). Une réponse perdue (création
// de la playlist, ajout du média, création du layout) est donc reprise au
// passage suivant, sans doublon.
//
// T20 : le média est vérifié (« en cours de conversion ») avant d'être ajouté à
// la playlist, et toute action qui l'utilise passe par `usingMedia`.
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
import { assertMediaReady, usingMedia, type MediaReadyMessages } from "./media-ready";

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

/** Publie un layout encore brouillon ; renvoie le layout publié (Xibo peut changer son identifiant). */
export async function publishIfDraft(xibo: XiboClient, layout: XiboLayout): Promise<XiboLayout> {
  if (Number(layout.publishedStatusId) === 1) return layout;
  try {
    const published = await xibo.publishLayout(layout.layoutId);
    return { ...layout, ...published, campaignId: published.campaignId ?? layout.campaignId };
  } catch (error) {
    // « Pas un brouillon » : déjà publié (publication faite, réponse perdue).
    if (!(error instanceof XiboValidationError)) throw error;
    const [current] = await xibo.listLayouts({ layoutId: layout.layoutId });
    if (Number(current?.publishedStatusId) !== 1) throw error;
    return { ...layout, ...current };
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

/** Layouts qui diffusent la playlist (rapport d'utilisation) ; playlist disparue → aucun. */
export async function layoutsOfPlaylist(xibo: XiboClient, playlistId: number): Promise<XiboLayoutUsage[]> {
  try {
    return byId(await xibo.listLayoutsUsingPlaylist(playlistId), (l) => l.layoutId);
  } catch (error) {
    if (error instanceof XiboNotFoundError) return [];
    throw error;
  }
}

/**
 * Ligne du rapport d'utilisation → layout complet (campagne propre et état de
 * publication). Si le rapport ne les donne pas, on relit le layout par
 * `GET /layout` ; s'il reste introuvable, erreur (réessayable) plutôt qu'une
 * mise en page dont on ne sait rien.
 */
async function toLayout(xibo: XiboClient, row: XiboLayoutUsage): Promise<XiboLayout> {
  if (row.campaignId !== undefined && row.publishedStatusId !== undefined) {
    return {
      layoutId: row.layoutId,
      campaignId: row.campaignId,
      layout: row.layout ?? "",
      publishedStatusId: row.publishedStatusId,
      ...(row.folderId !== undefined ? { folderId: row.folderId } : {}),
    };
  }
  const [read] = (await xibo.listLayouts({ layoutId: row.layoutId })).filter((l) => l.layoutId === row.layoutId);
  if (read) return read;
  throw new XiboUnexpectedResponseError(
    `Réponse inattendue de Xibo pour GET /playlist/usage/layouts/{playlistId} : campagne ou état de publication du layout n° ${row.layoutId} absent.`,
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
  input: { folderId: number; name: string; xiboMediaId: number; messages: Pick<MediaReadyMessages, "tooLarge"> },
): Promise<FullscreenContent> {
  const { folderId, name, xiboMediaId, messages } = input;

  // 1. Playlist dédiée (retrouvée par son nom exact si sa création a eu une réponse perdue).
  const [found] = await findDedicatedPlaylists(xibo, folderId, name, (n) => n === name);
  const playlist = found ?? (await xibo.createPlaylist({ name, folderId }));

  // 2. Le média, seul (un ajout dont la réponse s'est perdue est retrouvé ici).
  const widgets = byId(playlist.widgets ?? [], (w) => w.displayOrder);
  const kept = widgets.find((w) => widgetHasMedia(w, xiboMediaId));
  for (const w of widgets) {
    if (w !== kept) await ignoreNotFound(() => xibo.deleteWidget(w.widgetId));
  }
  if (!kept) {
    // T20 : Xibo refuse un média pas encore converti (attente, voir media-ready.ts).
    await assertMediaReady(xibo, xiboMediaId, messages);
    await usingMedia(xibo, xiboMediaId, messages, () => xibo.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [xiboMediaId] }));
  }

  // 3. Layout plein écran de la playlist (retrouvé par le rapport d'utilisation).
  const rows = await layoutsOfPlaylist(xibo, playlist.playlistId);
  const row = rows.find((r) => r.publishedStatusId === 1) ?? rows[0];
  let layout = row
    ? await toLayout(xibo, row)
    : await usingMedia(xibo, xiboMediaId, messages, () =>
        xibo.createFullscreenLayout({ id: playlist.playlistId, type: "playlist", backgroundColor: "#000000" }),
      );
  // Renommé et rangé dans le dossier du client : toujours après la création
  // (nom et dossier choisis par Xibo), ensuite seulement s'ils ont changé.
  if (!row || layout.layout !== name || (layout.folderId !== undefined && Number(layout.folderId) !== folderId)) {
    await xibo.editLayout(layout.layoutId, { name, folderId });
    layout = { ...layout, layout: name, folderId };
  }
  const draft = layout;
  layout = await usingMedia(xibo, xiboMediaId, messages, () => publishIfDraft(xibo, draft));
  return { playlist, layout };
}

/**
 * Anciens layouts `type=media` (avant T22) nommés exactement `name` : par
 * `GET /layout` (si Xibo les montre) et par le rapport d'utilisation du média
 * (Xibo cache les layouts plein écran de `GET /layout`). `exclude` : layouts
 * de la nouvelle forme (qui portent le même nom). Le rapport du média est
 * une aide : s'il échoue (forme inattendue, média disparu), on continue sans
 * lui et on le note dans le journal du worker.
 */
export async function findLegacyLayouts(
  xibo: XiboClient,
  input: { name: string; folderId: number | null; xiboMediaId: number | null; exclude: Set<number>; warn: (message: string) => void },
): Promise<XiboLayoutUsage[]> {
  const { name, folderId, xiboMediaId, exclude } = input;
  const found = new Map<number, XiboLayoutUsage>();
  const keep = (l: XiboLayoutUsage) =>
    l.layout === name &&
    !exclude.has(l.layoutId) &&
    (folderId === null || l.folderId === undefined || Number(l.folderId) === folderId);
  for (const l of await xibo.listLayouts({ layout: name })) {
    if (keep(l)) found.set(l.layoutId, l);
  }
  if (xiboMediaId !== null) {
    try {
      for (const l of await xibo.listLayoutsUsingMedia(xiboMediaId)) {
        if (keep(l) && !found.has(l.layoutId)) found.set(l.layoutId, l);
      }
    } catch (error) {
      if (!(error instanceof XiboNotFoundError || error instanceof XiboUnexpectedResponseError)) throw error;
      input.warn(
        `anciens layouts « ${name} » non recherchés par le média Xibo n° ${xiboMediaId} (${error.message}) ; seuls ceux visibles par GET /layout sont retirés.`,
      );
    }
  }
  return byId([...found.values()], (l) => l.layoutId);
}
