// T83b — base en panne à la énième requête de CHAQUE action de l'app web (la
// lecture de la session comprise) : l'erreur que Next écrirait au journal et la
// console ne contiennent ni e-mail, ni nom, ni requête. Actions réelles, de bout
// en bout ; Drizzle fabrique sa vraie erreur.
//
// L'inventaire est complet par construction : un fichier « use server » ou une
// action absents de la liste font échouer le premier test.
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { breakQueries, createAuthFixture, EMAILS, everything, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  alerts,
  campaignMedia,
  campaigns,
  campaignScreens,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  invitations,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  serviceHeartbeat,
  serviceState,
  users,
} from "@/server/db/schema";
import * as common from "./actions";
import { actionFailure } from "./action-failure";
import * as admin from "./admin/actions";
import * as management from "./admin/gestion-actions";
import * as team from "./admin/equipe/actions";
import * as campaign from "./(client)/campagnes/actions";
import * as express from "./(client)/diffusion-express/actions";
import * as editor from "./(client)/ecrans/[id]/actions";
import * as screensPage from "./(client)/ecrans/actions";
import * as library from "./(client)/mediatheque/actions";
import * as settings from "./(client)/reglages/actions";
import * as login from "./connexion/actions";
import * as invitationPage from "./invitation/actions";
import { hashInvitationToken } from "@/server/auth/invitation-token";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// Limiteurs de tentatives : une heure passe entre deux essais, sinon les pannes répétées bloquent le compte.
vi.mock("@/server/auth/login-rate-limit", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/auth/login-rate-limit")>();
  let clock = 0;
  const now = () => (clock += 60 * 60 * 1000);
  return {
    ...real,
    LoginAttemptGuard: class extends real.LoginAttemptGuard {
      constructor(options: ConstructorParameters<typeof real.LoginAttemptGuard>[0] = {}) {
        super({ now, ...options });
      }
    },
    LoginRateLimiter: class extends real.LoginRateLimiter {
      constructor(options: ConstructorParameters<typeof real.LoginRateLimiter>[0] = {}) {
        super({ now, ...options });
      }
    },
  };
});

const MODULES: Record<string, object> = {
  "src/app/actions.ts": common,
  "src/app/admin/actions.ts": admin,
  "src/app/admin/gestion-actions.ts": management,
  "src/app/admin/equipe/actions.ts": team,
  "src/app/(client)/campagnes/actions.ts": campaign,
  "src/app/(client)/diffusion-express/actions.ts": express,
  "src/app/(client)/ecrans/[id]/actions.ts": editor,
  "src/app/(client)/ecrans/actions.ts": screensPage,
  "src/app/(client)/mediatheque/actions.ts": library,
  "src/app/(client)/reglages/actions.ts": settings,
  "src/app/connexion/actions.ts": login,
  "src/app/invitation/actions.ts": invitationPage,
};

const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;
const FAR = new Date("2037-01-01T00:00:00Z");
let f: AuthFixture;
let counter = 0;

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries({ espaceClientId: f.ids.A, ...values })) data.set(key, value);
  return data;
}

// Données : tous les noms contiennent « temoin », qui ne doit jamais sortir.
const one = async <T>(rows: Promise<T[]>): Promise<T> => (await rows)[0]!;
const newScreen = async (clientId: string | null) => {
  counter++;
  const restaurantId = clientId === null ? null : (await one(f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, clientId)))).id;
  const row = await one(
    f.handle.db
      .insert(screens)
      .values({ clientId, restaurantId, name: `Vitrine temoin ${counter}`, xiboDisplayId: counter, xiboDisplayGroupId: 1000 + counter, xiboPlaylistId: 2000 + counter })
      .returning(),
  );
  if (clientId === null) return { id: row.id, jobId: "" };
  const job = await one(
    f.handle.db.insert(jobs).values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: row.id } }).returning(),
  );
  return { id: row.id, jobId: job.id };
};
const newMedia = async (values: Partial<typeof media.$inferInsert> = {}) =>
  (
    await one(
      f.handle.db
        .insert(media)
        .values({ clientId: f.ids.A, name: "Menu temoin", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 5000 + counter++, ...values })
        .returning(),
    )
  ).id;
const newItem = async (screenId?: string) => {
  const target = screenId ?? (await newScreen(f.ids.A)).id;
  const [last] = await f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, target));
  return (await one(f.handle.db.insert(screenItems).values({ screenId: target, mediaId: await newMedia(), position: last ? 1 : 0 }).returning())).id;
};
const newCampaign = async (status: "active" | "paused") => {
  const { db } = f.handle;
  const row = await one(
    db.insert(campaigns).values({ clientId: f.ids.A, name: "Promo temoin", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace", status }).returning(),
  );
  await db.insert(campaignMedia).values({ campaignId: row.id, mediaId: await newMedia(), position: 0 });
  await db.insert(campaignScreens).values({ campaignId: row.id, screenId: (await newScreen(f.ids.A)).id });
  return row.id;
};
const newClient = async (active = true) => {
  const row = await one(f.handle.db.insert(clients).values({ name: "Bistrot temoin", city: "Ville temoin", active }).returning());
  await f.handle.db.insert(restaurants).values({ clientId: row.id, name: "Bistrot temoin" });
  return row.id;
};
const newUser = async (active = true) =>
  (await one(f.handle.db.insert(users).values({ email: `zoe.temoin${counter++}@example.com`, name: "Zoé Temoin", role: "client", clientId: f.ids.A, active }).returning())).id;
const newRestaurant = async (clientId = f.ids.A) =>
  (await one(f.handle.db.insert(restaurants).values({ clientId, name: `Bastille temoin ${counter++}` }).returning())).id;
/** Invitation en cours chez A (T107b2), jeton connu. */
const newInvitation = async () => {
  const token = `I${String(counter++).padStart(42, "0")}`;
  const userId = (await one(f.handle.db.insert(users).values({ email: `ines.temoin${counter++}@example.com`, name: "Inès Temoin", role: "client", clientId: f.ids.A }).returning())).id;
  await f.handle.db.insert(invitations).values({ userId, clientId: f.ids.A, tokenHash: hashInvitationToken(token), emailStatus: "sent", expiresAt: FAR });
  return token;
};
const campaignForm = async (over: Record<string, string> = {}) =>
  form({
    name: "Promo temoin", mediaIds: await newMedia(), screenIds: (await newScreen(f.ids.A)).id,
    frequency: "daily", allDay: "1", startDate: "2037-01-01", mode: "replace", ...over,
  });

const idle = { status: "idle" as const, message: null };
const formIdle = { ...idle, errors: {} };

interface Case {
  /** Texte de l'erreur levée ; nul : l'action ne lève rien elle-même (message affiché, ou base jamais lue après la session). */
  label: string | null;
  who: "a" | "admin" | "space" | "nobody";
  /** Prépare les données puis renvoie l'appel à répéter jusqu'à ce qu'il aboutisse. */
  prepare: () => Promise<() => Promise<unknown>>;
  /** L'action ferme la session même quand elle échoue : nouvelle connexion à chaque essai. */
  loginEachTime?: boolean;
}
const simple = (label: string | null, who: Case["who"], prepare: Case["prepare"], extra: Partial<Case> = {}): Case => ({ label, who, prepare, ...extra });

const INVENTORY: Record<string, Record<string, Case[]>> = {
  "src/app/actions.ts": {
    seDeconnecter: [simple("Déconnexion", "space", async () => () => common.seDeconnecter(), { loginEachTime: true })],
    quitterEspace: [simple("Sortie d'un espace client", "space", async () => () => common.quitterEspace(form({})))],
  },
  "src/app/connexion/actions.ts": {
    // La base en panne y est déjà un message (T79b) ; l'erreur est remplacée si elle sort quand même.
    seConnecter: [
      simple(null, "nobody", async () => () => login.seConnecter({ error: null, email: "" }, form({ email: EMAILS.b, password: PASSWORDS.b }))),
      simple(null, "nobody", async () => () => login.seConnecter({ error: null, email: "" }, form({ email: EMAILS.b, password: PASSWORDS.b })), { loginEachTime: true }),
    ],
    choisirLangue: [simple(null, "nobody", async () => () => login.choisirLangue(form({ langue: "en" })))],
  },
  "src/app/invitation/actions.ts": {
    lireInvitation: [simple("Lecture d'une invitation", "nobody", async () => {
      const token = await newInvitation();
      return () => invitationPage.lireInvitation(token);
    })],
    // signIn transforme lui-même la base en panne en message (T79b) : seule l'acceptation lève.
    accepterInvitation: [simple("Acceptation d'une invitation", "nobody", async () => {
      const token = await newInvitation();
      return () => invitationPage.accepterInvitation({ status: "idle" }, form({ jeton: token, motDePasse: "Gerante-solide-2026", confirmation: "Gerante-solide-2026" }));
    })],
  },
  "src/app/admin/actions.ts": {
    ouvrirEspace: [simple("Ouverture d'un espace client", "admin", async () => () => admin.ouvrirEspace(form({ clientId: f.ids.B })))],
    debloquerMedia: [
      simple("Déblocage d'un média", "admin", async () => {
        const mediaId = await newMedia({ deletingAt: new Date() });
        await f.handle.db.insert(jobs).values({ clientId: f.ids.A, type: "delete_media", status: "failed", createdByRole: "client", payload: { mediaId } });
        return () => admin.debloquerMedia(form({ mediaId }));
      }),
    ],
    marquerAlerteTraitee: [
      simple("Traitement d'une alerte", "admin", async () => {
        const alert = await one(f.handle.db.insert(alerts).values({ clientId: f.ids.A, type: "screen_offline", message: "Vitrine temoin hors ligne" }).returning());
        return () => admin.marquerAlerteTraitee(form({ alertId: alert.id }));
      }),
    ],
    envoyerEmailEssai: [
      simple("Envoi d'un e-mail d'essai", "admin", async () => {
        await f.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: new Date(), lastSyncOkAt: new Date() });
        await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
        return () => admin.envoyerEmailEssai().then(({ message }) => ({ status: message === null ? "ok" : "error", message }));
      }),
    ],
  },
  "src/app/admin/equipe/actions.ts": {
    inviterMembre: [
      simple("Invitation d'un membre de l'équipe", "admin", async () => {
        await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
        const email = `eva.temoin${counter++}@example.com`;
        return () => team.inviterMembre({ status: "idle" }, form({ email, nom: "Eva Temoin" }));
      }),
    ],
    creerMembre: [
      simple("Création d'un membre de l'équipe", "admin", async () => {
        const email = `eva.temoin${counter++}@example.com`;
        return () => team.creerMembre({ status: "idle" }, form({ email, nom: "Eva Temoin" }));
      }),
    ],
    renvoyerInvitationMembre: [
      simple("Renvoi de l'invitation d'un membre de l'équipe", "admin", async () => {
        await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
        const email = `eva.temoin${counter++}@example.com`;
        await team.inviterMembre({ status: "idle" }, form({ email, nom: "Eva Temoin" }));
        const [user] = await f.handle.db.select({ id: users.id }).from(users).where(eq(users.email, email));
        return () => team.renvoyerInvitationMembre({ status: "idle" }, form({ userId: user!.id }));
      }),
    ],
    desactiverMembre: [
      simple("Désactivation d'un membre de l'équipe", "admin", async () => {
        const userId = (await one(f.handle.db.insert(users).values({ email: `eva.temoin${counter++}@example.com`, name: "Eva Temoin", role: "admin" }).returning())).id;
        return () => team.desactiverMembre(form({ userId }));
      }),
    ],
    reactiverMembre: [
      simple("Réactivation d'un membre de l'équipe", "admin", async () => {
        const userId = (await one(f.handle.db.insert(users).values({ email: `eva.temoin${counter++}@example.com`, name: "Eva Temoin", role: "admin", active: false }).returning())).id;
        return () => team.reactiverMembre(form({ userId }));
      }),
    ],
  },
  "src/app/admin/gestion-actions.ts": {
    attribuerEcran: [
      simple("Attribution d'un écran", "admin", async () => {
        const { id } = await newScreen(null);
        return () => management.attribuerEcran({ status: "idle" }, form({ screenId: id, clientId: f.ids.A, nom: "Salle temoin" }));
      }),
    ],
    retirerEcran: [
      simple("Retrait d'un écran", "admin", async () => {
        const { id, jobId } = await newScreen(f.ids.A);
        return () => management.retirerEcran({ status: "idle" }, form({ screenId: id, attenduClientId: f.ids.A, attenduTacheId: jobId }));
      }),
    ],
    relancerPreparation: [
      simple("Relance d'une préparation", "admin", async () => {
        const { id, jobId } = await newScreen(f.ids.A);
        await f.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, jobId));
        return () => management.relancerPreparation({ status: "idle" }, form({ screenId: id, attenduClientId: f.ids.A, attenduTacheId: jobId }));
      }),
    ],
    reverifierEcran: [
      simple("Vérification d'un écran", "admin", async () => {
        const { id } = await newScreen(f.ids.A);
        return () => management.reverifierEcran({ status: "idle" }, form({ screenId: id }));
      }),
    ],
    supprimerEcran: [
      simple("Suppression d'un écran", "admin", async () => {
        const { id } = await newScreen(null);
        return () => management.supprimerEcran({ status: "idle" }, form({ screenId: id }));
      }),
    ],
    creerClient: [simple("Création d'un client", "admin", async () => () => management.creerClient({ status: "idle" }, form({ nom: "Crêperie temoin", ville: "Ville temoin" })))],
    desactiverClient: [
      simple("Désactivation d'un client", "admin", async () => {
        const clientId = await newClient();
        return () => management.desactiverClient(form({ clientId }));
      }),
    ],
    reactiverClient: [
      simple("Réactivation d'un client", "admin", async () => {
        const clientId = await newClient(false);
        return () => management.reactiverClient(form({ clientId }));
      }),
    ],
    relancerArret: [
      simple("Relance de l'arrêt d'un client", "admin", async () => {
        const clientId = await newClient();
        await newScreen(clientId);
        await management.desactiverClient(form({ clientId })).catch(() => undefined);
        await f.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.clientId, clientId));
        return () => management.relancerArret(form({ clientId }));
      }),
    ],
    creerUtilisateur: [
      simple("Création d'un compte", "admin", async () => {
        const email = `lea.temoin${counter++}@example.com`;
        return () => management.creerUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, email, nom: "Léa Temoin" }));
      }),
    ],
    // T107b1 : invitation par e-mail (SMTP réglé, vu par le worker).
    inviterUtilisateur: [
      simple("Invitation d'un compte", "admin", async () => {
        await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
        const email = `ines.temoin${counter++}@example.com`;
        return () => management.inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, email, nom: "Inès Temoin" }));
      }),
    ],
    renvoyerInvitation: [
      simple("Renvoi d'une invitation", "admin", async () => {
        await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
        const email = `ines.temoin${counter++}@example.com`;
        await management.inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, email, nom: "Inès Temoin" }));
        const [user] = await f.handle.db.select({ id: users.id }).from(users).where(eq(users.email, email));
        return () => management.renvoyerInvitation({ status: "idle" }, form({ clientId: f.ids.A, userId: user!.id }));
      }),
    ],
    renouvelerMotDePasse: [
      simple("Nouveau mot de passe d'un compte", "admin", async () => {
        const userId = await newUser();
        return () => management.renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId }));
      }),
    ],
    // T151b : changement d'adresse e-mail d'un compte (nouvelle adresse à chaque essai).
    modifierAdresseEmail: [
      simple("Changement d'adresse e-mail", "admin", async () => {
        const userId = await newUser();
        return () => management.modifierAdresseEmail({ status: "idle" }, form({ userId, email: `zoe.nouvelle.temoin${counter++}@example.com` }));
      }),
    ],
    reglerRestaurantsUtilisateur: [
      simple("Réglage des restaurants d'un compte", "admin", async () => {
        const userId = await newUser();
        const restaurantIds = await newRestaurant();
        return () => management.reglerRestaurantsUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, userId, acces: "limite", restaurantIds }));
      }),
    ],
    desactiverUtilisateur: [
      simple("Désactivation d'un compte", "admin", async () => {
        const userId = await newUser();
        return () => management.desactiverUtilisateur(form({ clientId: f.ids.A, userId }));
      }),
    ],
    reactiverUtilisateur: [
      simple("Réactivation d'un compte", "admin", async () => {
        const userId = await newUser(false);
        return () => management.reactiverUtilisateur(form({ clientId: f.ids.A, userId }));
      }),
    ],
    creerRestaurant: [simple("Création d'un restaurant", "admin", async () => () => management.creerRestaurant({ status: "idle" }, form({ clientId: f.ids.A, nom: "Annexe temoin" })))],
    modifierRestaurant: [
      simple("Réglage d'un restaurant", "admin", async () => {
        const restaurantId = await newRestaurant();
        return () => management.modifierRestaurant({ status: "idle" }, form({ restaurantId, nom: "Terrasse temoin", fermeture: "23:00" }));
      }),
    ],
    changerRestaurantEcran: [
      simple("Changement de restaurant d'un écran", "admin", async () => {
        const restaurantId = await newRestaurant();
        const { id } = await newScreen(f.ids.A);
        return () => management.changerRestaurantEcran({ status: "idle" }, form({ screenId: id, restaurantId }));
      }),
    ],
  },
  "src/app/(client)/campagnes/actions.ts": {
    mettreEnPause: [
      simple("Mise en pause d'une campagne", "a", async () => {
        const campaignId = await newCampaign("active");
        return () => campaign.mettreEnPause(idle, form({ campaignId }));
      }),
    ],
    reprendre: [
      simple("Reprise d'une campagne", "a", async () => {
        const campaignId = await newCampaign("paused");
        return () => campaign.reprendre(idle, form({ campaignId }));
      }),
    ],
    dupliquer: [
      simple("Copie d'une campagne", "a", async () => {
        const campaignId = await newCampaign("active");
        return () => campaign.dupliquer(idle, form({ campaignId }));
      }),
    ],
    supprimer: [
      simple("Suppression d'une campagne", "a", async () => {
        const campaignId = await newCampaign("active");
        return () => campaign.supprimer(idle, form({ campaignId }));
      }),
    ],
    enregistrerCampagne: [
      simple("Enregistrement d'une campagne", "a", async () => {
        const data = await campaignForm();
        return () => campaign.enregistrerCampagne(formIdle, data);
      }),
      simple("Enregistrement d'une campagne", "a", async () => {
        const data = await campaignForm({ campaignId: await newCampaign("paused"), name: "Fête temoin" });
        return () => campaign.enregistrerCampagne(formIdle, data);
      }),
    ],
  },
  "src/app/(client)/diffusion-express/actions.ts": {
    lancerDiffusion: [
      simple(null, "a", async () => {
        const data = form({ mediaId: await newMedia(), screenIds: (await newScreen(f.ids.A)).id, fin: "duree", dureeMinutes: "60" });
        return () => express.lancerDiffusion(formIdle, data);
      }),
    ],
    annulerDiffusion: [
      simple(null, "a", async () => {
        const row = await one(
          f.handle.db
            .insert(expressBroadcasts)
            .values({ clientId: f.ids.A, mediaId: await newMedia(), startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: FAR, status: "active" })
            .returning(),
        );
        await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row.id, screenId: (await newScreen(f.ids.A)).id });
        return () => express.annulerDiffusion(idle, form({ id: row.id }));
      }),
    ],
  },
  "src/app/(client)/ecrans/actions.ts": {
    rafraichirCapture: [
      simple(null, "a", async () => {
        const { id } = await newScreen(f.ids.A);
        return () => screensPage.rafraichirCapture(idle, form({ screenId: id }));
      }),
    ],
    actualiserEcrans: [simple(null, "a", async () => () => screensPage.actualiserEcrans())],
  },
  "src/app/(client)/ecrans/[id]/actions.ts": {
    ajouterMedia: [
      simple("Ajout d'un média à un écran", "a", async () => {
        const data = form({ screenId: (await newScreen(f.ids.A)).id, mediaId: await newMedia() });
        return () => editor.ajouterMedia(idle, data);
      }),
    ],
    ajouterMediaDepose: [
      simple("Ajout d'un fichier déposé à un écran", "a", async () => {
        const data = form({ screenId: (await newScreen(f.ids.A)).id, mediaId: await newMedia() });
        return () => editor.ajouterMediaDepose(idle, data);
      }),
    ],
    modifierElement: [
      simple("Réglage d'un élément d'écran", "a", async () => {
        const itemId = await newItem();
        return () => editor.modifierElement(idle, form({ itemId, duree: "12" }));
      }),
    ],
    retirerElement: [
      simple("Retrait d'un élément d'écran", "a", async () => {
        const itemId = await newItem();
        return () => editor.retirerElement(idle, form({ itemId }));
      }),
    ],
    reordonnerElements: [
      simple("Changement d'ordre d'un écran", "a", async () => {
        const { id } = await newScreen(f.ids.A);
        const [first, second] = [await newItem(id), await newItem(id)];
        const data = form({ screenId: id });
        for (const itemId of [second, first]) data.append("itemIds", itemId);
        return () => editor.reordonnerElements(idle, data);
      }),
    ],
    annulerModifications: [
      simple("Annulation des modifications d'un écran", "a", async () => {
        const { id } = await newScreen(f.ids.A);
        await newItem(id);
        return () => editor.annulerModifications(idle, form({ screenId: id }));
      }),
    ],
    publierEcran: [
      simple("Demande de publication d'un écran", "a", async () => {
        const { id } = await newScreen(f.ids.A);
        await newItem(id);
        return () => editor.publierEcran(idle, form({ screenId: id }));
      }),
    ],
  },
  "src/app/(client)/mediatheque/actions.ts": {
    supprimerMedia: [
      simple("Suppression d'un média", "a", async () => {
        const mediaId = await newMedia();
        return () => library.supprimerMedia({ status: "idle" }, form({ mediaId }));
      }),
    ],
    reessayerEnvoi: [
      simple("Nouvel envoi d'un média", "a", async () => {
        const mediaId = await newMedia({ xiboMediaId: null });
        return () => library.reessayerEnvoi({ status: "idle" }, form({ mediaId }));
      }),
    ],
  },
  "src/app/(client)/reglages/actions.ts": {
    enregistrerRestaurant: [
      simple("Réglage d'un restaurant", "a", async () => {
        const restaurantId = await newRestaurant();
        return () => settings.enregistrerRestaurant({ status: "idle" }, form({ restaurantId, nom: "Comptoir temoin", fermeture: "" }));
      }),
    ],
    changerLangue: [simple("Changement de langue", "a", async () => () => settings.changerLangue(form({ langue: "en" })))],
    // En dernier : le mot de passe de la personne n'est plus celui des données de départ.
    changerMotDePasse: [
      simple("Changement de mot de passe", "a", async () => () =>
        settings.changerMotDePasse(
          { status: "idle" },
          form({ motDePasseActuel: PASSWORDS.a, nouveauMotDePasse: "nouveau-secret-solide", confirmation: "nouveau-secret-solide" }),
        )),
    ],
  },
};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(() => f.close());
beforeEach(() => {
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

async function logIn(who: Case["who"]): Promise<void> {
  state.headers = who === "nobody" ? new Headers() : await f.login(who === "a" ? "a" : "admin");
  if (who === "space") await f.service.openClientSpace((await f.service.getSession(state.headers))!, f.ids.A);
}

const digest = (error: unknown) => String((error as { digest?: unknown } | undefined)?.digest ?? "");

describe("T83b — base en panne dans une action : l'erreur levée ne contient aucune donnée", () => {
  it("inventaire complet des actions serveur", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const files = fs
      .readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
      .map((file) => `src/${file.replaceAll(path.sep, "/")}`)
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => /^\s*["']use server["'];?/m.test(fs.readFileSync(path.join(root, file), "utf8")));
    expect(files.sort()).toEqual(Object.keys(INVENTORY).sort());
    for (const [file, actions] of Object.entries(INVENTORY)) expect(Object.keys(actions).sort(), file).toEqual(Object.keys(MODULES[file]!).sort());
  });

  const all = Object.values(INVENTORY).flatMap((actions) => Object.entries(actions).flatMap(([name, cases]) => cases.map((c, i) => ({ name: `${name} ${i + 1}`, ...c }))));
  it.each(all)("$name", async ({ label, who, prepare, loginEachTime }) => {
    await logIn(who);
    const run = await prepare();
    const messages = new Set<string>();
    let last: { value?: unknown; error?: unknown } = {};
    for (let at = 0; ; at++) {
      expect(at).toBeLessThan(80);
      let hits = 0;
      // Panne qui dure, puis panne brève : la seconde finit par ne plus rien toucher, l'action aboutit.
      for (const lasting of [true, false]) {
        if (loginEachTime) await logIn(who);
        for (const method of METHODS) vi.mocked(console[method]).mockClear();
        const down = breakQueries(f.handle, (_text, index) => (lasting ? index >= at : index === at));
        last = await run().then((value) => ({ value }), (error: unknown) => ({ error }));
        down.repair();
        hits = down.hits;
        const { error } = last;
        const written = METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls).map(everything).join("\n");
        const text = `${everything(error)}\n${written}`;
        const where = `requête ${at}, ${lasting ? "panne qui dure" : "panne brève"}`;
        expect(text, where).not.toMatch(/temoin|Failed query|connexion refusée(?!, cookie)|Comptoir|Martin|mot-de-passe|nouveau-secret/i);
        for (const secret of [...Object.values(EMAILS), ...(state.headers.get("cookie")?.match(/[\w%-]{20,}/g) ?? [])]) expect(text, where).not.toContain(secret);
        if (error !== undefined && !/^NEXT_/.test(digest(error))) {
          expect(error, where).toBeInstanceOf(Error);
          expect(Object.getOwnPropertyNames(error).sort(), where).toEqual(["message", "stack"]);
          messages.add((error as Error).message);
        }
        if (hits === 0) break;
      }
      if (hits === 0) break;
    }
    // L'action a abouti une fois la base revenue : toutes ses requêtes ont donc été essayées.
    expect(last.value === undefined || (last.value as { status?: string }).status !== "error", everything(last)).toBe(true);
    if (last.error !== undefined) expect(digest(last.error)).toMatch(/^NEXT_REDIRECT;(?!.*erreur=)/);
    const expected = [...(label === null ? [] : [`${label} impossible\u00a0: ECONNREFUSED.`])];
    expect([...messages].filter((m) => m !== "Lecture de la session impossible\u00a0: ECONNREFUSED.")).toEqual(expected);
  }, 60_000);
});

describe("T83b — les navigations de Next passent telles quelles", () => {
  const redirection = (): Error => {
    try {
      redirect("/connexion");
    } catch (error) {
      return error as Error;
    }
  };

  it("elle-même, ou au fond d'une autre erreur : Next reçoit la navigation", () => {
    const nav = redirection();
    expect(actionFailure("Essai", nav)).toBe(nav);
    expect(actionFailure("Essai", new Error("zoe.temoin", { cause: new Error("b", { cause: nav }) }))).toBe(nav);
  });

  it("causes en boucle : remplacée, ou la navigation si elle est dans la boucle", () => {
    const a = new Error("zoe.temoin");
    const b = new Error("zoe.temoin", { cause: a });
    a.cause = b;
    expect(String(actionFailure("Essai", a))).toMatch(/^Error: Essai impossible\u00a0: Error \(src\/app\/actions-panne\.t83b\.test\.ts:\d+\)\.$/);
    const nav = redirection();
    (nav as { cause?: unknown }).cause = a;
    expect(actionFailure("Essai", a)).not.toBe(nav);
    a.cause = nav;
    expect(actionFailure("Essai", b)).toBe(nav);
  });
});
