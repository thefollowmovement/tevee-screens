// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : clients à part des parcours de T48, comme si le worker
// avait déjà tout préparé (les parcours tournent sans worker).
//
// - « La Verrière » (e2e/campagne-formulaire.spec.ts) : un écran, un design
//   prêt, et par format d'écran (ordinateur, téléphone) une campagne en pause.
//   Deux comptes : un en français, un en anglais.
// - « Chez Nino … » (e2e/admin-desactivation.spec.ts) : client actif à
//   désactiver puis réactiver, avec une campagne et une diffusion express en
//   cours. Un client par format d'écran : le parcours change son état.
// - « Le Vieux Four … » (même fichier) : client déjà désactivé dont l'arrêt a
//   échoué sur l'écran (tâche en échec, comme écrite par le worker).
// - Un compte de l'équipe Tevee réservé à ces parcours.
//
// Identifiants : médias plage `…e…`, Xibo 80xxx (docs/decisions.md, T14q et
// T48). Ces valeurs sont construites (`c.xibo + 1`…) : src/e2e-scripts.t14q.qa.test.ts
// importe `remplirParcours` et contrôle les valeurs réellement écrites en base
// (T49). Importer ce fichier n'a donc aucun effet : `main()` ne part que si le
// script est lancé. Refuse toute base qui n'est pas PGlite.
import { realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "@/server/auth/better-auth";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { DEMO_PASSWORD } from "@/server/db/seed";
import {
  campaignMedia,
  campaignScreens,
  campaigns,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  users,
} from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";
import { getStorageDir, resolveInStorage } from "@/server/storage";
import { solidPng } from "./e2e-png";

const FORMATS = ["ordinateur", "telephone"] as const;

type Handle = ReturnType<typeof createDatabase>;
type Tx = Parameters<Parameters<Handle["db"]["transaction"]>[0]>[0];
/** Fichier à poser dans STORAGE_DIR (chemin relatif). */
type StoredFile = { relative: string; content: Buffer };

/**
 * Vignette de « Brunch du dimanche » (La Verrière), comme celle du worker :
 * e2e/qa-mediatheque.spec.ts la relit (T49). Le nom d'une vignette est tiré au
 * hasard par l'application : il ne se déduit pas de l'identifiant du média.
 */
const VERRIERE_THUMBNAIL = "thumbnails/0e2e0e2e-0000-4000-8000-00000000e0e1.jpg";
/** Image JPEG unie, 16 × 9 pixels. */
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAAJABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAQL/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCAAVP/2Q==",
  "base64",
);

/** Un client avec un restaurant, un écran préparé et un design prêt (déjà dans Xibo). */
async function simpleClient(
  tx: Tx,
  now: Date,
  c: { key: string; name: string; city: string; active?: boolean; screenName: string; mediaId: string; mediaName: string; thumbnailPath?: string; xibo: number },
): Promise<StoredFile> {
  await tx.insert(clients).values({ id: `e2e-client-${c.key}`, name: c.name, city: c.city, active: c.active ?? true });
  await tx.insert(restaurants).values({ id: `e2e-restaurant-${c.key}`, clientId: `e2e-client-${c.key}`, name: c.name, closingTime: "22:00" });
  await tx.insert(screens).values({
    id: `e2e-screen-${c.key}`,
    clientId: `e2e-client-${c.key}`,
    restaurantId: `e2e-restaurant-${c.key}`,
    name: c.screenName,
    xiboDisplayId: c.xibo + 1,
    xiboDisplayGroupId: c.xibo + 2,
    xiboPlaylistId: c.xibo + 3,
    xiboLayoutId: c.xibo + 4,
    xiboCampaignId: c.xibo + 5,
    online: true,
    mediaStatus: "up_to_date",
    lastSeenAt: now,
  });
  // Préparation réussie hier : sans elle, l'écran est « pas encore prêt » et refuse toute campagne.
  const preparedAt = new Date(now.getTime() - 24 * 3_600_000);
  await tx.insert(jobs).values({
    id: `e2e-job-${c.key}-preparation`,
    clientId: `e2e-client-${c.key}`,
    type: "prepare_screen",
    payload: { screenId: `e2e-screen-${c.key}` },
    status: "succeeded",
    createdByRole: "admin",
    attempts: 1,
    createdAt: preparedAt,
    finishedAt: preparedAt,
  });
  await tx.insert(media).values({
    id: c.mediaId,
    clientId: `e2e-client-${c.key}`,
    name: c.mediaName,
    type: "image",
    sizeBytes: 512_000,
    mimeType: "image/png",
    thumbnailPath: c.thumbnailPath ?? null,
    xiboMediaId: c.xibo + 6,
    width: 1920,
    height: 1080,
  });
  return { relative: `media/${c.mediaId}.png`, content: solidPng(32, 18, [0x23, 0x13, 0x1e]) };
}

/** Campagne « tous les jours, toute la journée » depuis 10 jours : en diffusion quelle que soit l'heure du test. */
async function alwaysOnCampaign(tx: Tx, now: Date, c: { id: string; key: string; name: string; mediaId: string; status: "active" | "paused" }) {
  await tx.insert(campaigns).values({
    id: c.id,
    clientId: `e2e-client-${c.key}`,
    name: c.name,
    frequency: "daily",
    allDay: true,
    startDate: addDays(parisDayOf(now), -10),
    mode: "rotation",
    status: c.status,
  });
  await tx.insert(campaignMedia).values({ campaignId: c.id, mediaId: c.mediaId, position: 0 });
  await tx.insert(campaignScreens).values({ campaignId: c.id, screenId: `e2e-screen-${c.key}` });
}

/**
 * Écrit toutes les données des parcours ; rend les fichiers à poser sur le
 * disque. Toutes les dates écrites se calent sur `now` (T116) : aucune aide
 * ne relit l'horloge. Seules les colonnes de suivi que la base remplit seule
 * (`created_at`, `updated_at` laissés vides ici) gardent l'heure de la base.
 */
export async function remplirParcours(tx: Tx, hash: string, now: Date = new Date()): Promise<StoredFile[]> {
  const files: StoredFile[] = [{ relative: VERRIERE_THUMBNAIL, content: JPEG }];
  const account = async (u: { id: string; email: string; name: string; clientId: string | null; locale?: "fr" | "en" }) => {
    await tx.insert(users).values({ ...u, role: u.clientId === null ? "admin" : "client" });
    await storePasswordHash(tx, u.id, hash);
  };
  await account({ id: "e2e-user-parcours-admin", email: "parcours-admin@example.com", name: "Équipe Tevee (parcours)", clientId: null });

  // Formulaire de campagne.
  const VERRIERE_MEDIA = "0e2e0000-0000-4000-8000-0000000000e1";
  files.push(await simpleClient(tx, now, { key: "verriere", name: "La Verrière", city: "Lille", screenName: "Grande salle", mediaId: VERRIERE_MEDIA, mediaName: "Brunch du dimanche", thumbnailPath: VERRIERE_THUMBNAIL, xibo: 80100 }));
  await account({ id: "e2e-user-verriere-fr", email: "gerant@laverriere.example.com", name: "Gérant de La Verrière", clientId: "e2e-client-verriere" });
  await account({ id: "e2e-user-verriere-en", email: "manager@laverriere.example.com", name: "La Verrière manager", clientId: "e2e-client-verriere", locale: "en" });

  for (const [i, format] of FORMATS.entries()) {
    await alwaysOnCampaign(tx, now, { id: `e2e-campaign-verriere-pause-${format}`, key: "verriere", name: `Goûter ${format}`, mediaId: VERRIERE_MEDIA, status: "paused" });

    // Client à désactiver puis réactiver.
    const nino = `nino-${format}`;
    const ninoMedia = `0e2e0000-0000-4000-8000-0000000000e${2 + i}`;
    files.push(await simpleClient(tx, now, { key: nino, name: `Chez Nino ${format}`, city: "Nice", screenName: "Four à pizza", mediaId: ninoMedia, mediaName: "Pizza du jour", xibo: 80200 + i * 100 }));
    await account({ id: `e2e-user-${nino}`, email: `nino.${format}@cheznino.example.com`, name: "Nino", clientId: `e2e-client-${nino}` });
    await alwaysOnCampaign(tx, now, { id: `e2e-campaign-${nino}`, key: nino, name: "Pizza à emporter", mediaId: ninoMedia, status: "active" });
    await tx.insert(expressBroadcasts).values({
      id: `e2e-express-${nino}`,
      clientId: `e2e-client-${nino}`,
      mediaId: ninoMedia,
      startsAt: new Date(now.getTime() - 10 * 60_000),
      endsAt: new Date(now.getTime() + 12 * 3_600_000),
      status: "active",
      xiboEventId: 80207 + i * 100,
    });
    await tx.insert(expressBroadcastScreens).values({ broadcastId: `e2e-express-${nino}`, screenId: `e2e-screen-${nino}` });

    // Client désactivé, arrêt en échec sur son seul écran (Xibo en panne pendant la désactivation).
    const four = `vieux-four-${format}`;
    files.push(await simpleClient(tx, now, {
      key: four,
      name: `Le Vieux Four ${format}`,
      city: "Metz",
      active: false,
      screenName: "Étal du four",
      mediaId: `0e2e0000-0000-4000-8000-0000000000e${4 + i}`,
      mediaName: "Pain au levain",
      xibo: 80400 + i * 100,
    }));
    const stoppedAt = new Date(now.getTime() - 3_600_000);
    await tx.insert(jobs).values({
      id: `e2e-job-${four}-arret`,
      clientId: `e2e-client-${four}`,
      type: "prepare_screen",
      payload: { screenId: `e2e-screen-${four}`, clientState: "inactive", clientStateAt: stoppedAt.toISOString() },
      status: "failed",
      createdByRole: "admin",
      attempts: 3,
      error: "Le serveur d'affichage ne répond pas.",
      createdAt: stoppedAt,
      finishedAt: new Date(stoppedAt.getTime() + 60_000),
    });
  }
  return files;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    const { db } = handle;
    const hash = await hashPassword(createAuth(db), DEMO_PASSWORD);
    const files = await db.transaction((tx) => remplirParcours(tx, hash));
    for (const { relative, content } of files) {
      const full = resolveInStorage(getStorageDir(), relative);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
  } finally {
    await handle.close();
  }
  console.log("Clients des parcours T48 remplis (campagne, désactivation, arrêt en échec).");
}

/**
 * Script lancé directement (pas importé). T98a : chemins comparés après
 * résolution des liens symboliques : Node charge le script par son vrai
 * chemin, alors que `process.argv[1]` garde celui de la commande ; lancé par
 * un chemin passant par un lien, le script ne faisait rien et sortait en 0.
 * T99b : lancé sans l'extension (`tsx scripts/e2e-parcours`), `process.argv[1]`
 * n'existe pas tel quel : essayé aussi avec l'extension de ce fichier.
 * T137 : de même quand ce chemin existe mais n'est pas un fichier (un dossier
 * `e2e-parcours/` à côté du script) : sinon le script sortait en 0 sans rien faire.
 */
function launchedDirectly(): boolean {
  const launched = process.argv[1];
  if (!launched) return false;
  const real = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return null;
    }
  };
  const self = fileURLToPath(import.meta.url);
  const me = real(self);
  if (me === null) return false;
  /** Le chemin donné sans extension, complété par celle de ce fichier. */
  const withOwnExtension = (file: string) => (path.extname(file) === "" ? real(file + path.extname(self)) : null);
  const exact = real(launched);
  const given = exact !== null && statSync(exact).isFile() ? exact : withOwnExtension(launched);
  return given === me;
}

if (launchedDirectly()) {
  main().catch((error: unknown) => {
    console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
