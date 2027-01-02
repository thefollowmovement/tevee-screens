// T16c2 : relecture finale de l'anglais. CHAQUE page de l'app (liste réelle des
// `page.tsx` de src/app, un test échoue si une nouvelle page n'est pas
// couverte) est rendue de bout en bout (page → services → garde → session
// better-auth → base PGlite) pour une personne réglée en anglais : commerçant,
// gérant limité à un restaurant, admin dans l'espace d'un client (bandeau),
// pages admin, page de connexion (cookie). Données non vides (écrans, campagne,
// diffusion express, alertes, média, journal, écart), noms saisis neutres.
// Vérifie : aucun texte du dictionnaire français, aucune lettre accentuée
// française, aucun mot français courant, `<html lang="en">`, titres d'onglet ;
// et, dans les deux langues, aucun mot de Xibo ni code HTTP côté commerçant.
// Horloge figée au jeudi 26 novembre 2026, 11:30 à Paris.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, notInArray } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { MessageKey, MessageRef } from "@/i18n";
import type { AdminKey } from "@/i18n/admin";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import {
  createAuthFixture,
  type AuthFixture,
} from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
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
  serviceState,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  cookieLocale: undefined as string | undefined,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) =>
      name === "tevee.langue" && state.cookieLocale
        ? { name, value: state.cookieLocale }
        : undefined,
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  refresh: () => undefined,
}));
vi.mock("next/font/local", () => ({
  default: () => ({
    className: "police-albert",
    variable: "variable-albert",
    style: {},
  }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Jeudi 26 novembre 2026, 11:30 à Paris. */
const NOW = new Date("2026-11-26T10:30:00Z");
const HOUR = 3_600_000;

/** Noms saisis, neutres (ni accents ni mots français) : jamais traduits. */
const NAMES = {
  clientA: "Shop A",
  clientB: "Shop B",
  userA: "Owner A",
  userB: "Owner B",
  admin: "Tevee Admin",
  resto1: "Restaurant 1",
  resto2: "Restaurant 2",
  restoB: "Restaurant B",
  screen1: "Screen 1",
  screen2: "Screen 2",
  screen9: "Screen 9",
  screenB: "Screen B",
  picture: "Picture 1",
  video: "Clip 1",
  pictureB: "Picture B",
  campaign: "Campaign 1",
  oldCampaign: "Campaign 0",
  campaignB: "Campaign B",
  // Équipe Tevee (T152b) : autres membres de l'équipe.
  teamActive: "Member A",
  teamInvited: "Member B",
  teamOff: "Member C",
  teamFailed: "Member D",
};

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids = {
  resto1: "",
  resto2: "",
  restoB: "",
  screen1: "",
  screen2: "",
  screen9: "",
  screenB: "",
  picture: "",
  video: "",
  pictureB: "",
  campaign: "",
  campaignB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16c2-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  state.headers = new Headers();
  state.cookieLocale = undefined;
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(userRestaurants);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  await db.delete(invitations);
  await db
    .delete(users)
    .where(notInArray(users.id, [f.ids.admin, f.ids.userA, f.ids.userB]));
  await db.delete(clients).where(notInArray(clients.id, [f.ids.A, f.ids.B]));
  await db
    .update(clients)
    .set({ name: NAMES.clientA, city: "Paris", active: true })
    .where(eq(clients.id, f.ids.A));
  await db
    .update(clients)
    .set({ name: NAMES.clientB, city: "Lyon", active: true })
    .where(eq(clients.id, f.ids.B));
  await db
    .update(users)
    .set({ name: NAMES.userA })
    .where(eq(users.id, f.ids.userA));
  await db
    .update(users)
    .set({ name: NAMES.userB })
    .where(eq(users.id, f.ids.userB));
  await db
    .update(users)
    .set({ name: NAMES.admin })
    .where(eq(users.id, f.ids.admin));
  await db
    .update(users)
    .set({ limitedToRestaurants: false, locale: "fr", active: true });

  const resto = async (
    clientId: string,
    name: string,
    closingTime: string | null,
  ) =>
    (
      await db
        .insert(restaurants)
        .values({ clientId, name, closingTime })
        .returning()
    )[0]!.id;
  ids.resto1 = await resto(f.ids.A, NAMES.resto1, "23:30");
  ids.resto2 = await resto(f.ids.A, NAMES.resto2, null);
  ids.restoB = await resto(f.ids.B, NAMES.restoB, "22:00");

  const screen = async (
    clientId: string | null,
    restaurantId: string | null,
    name: string,
    n: number,
    lastSeenAt: Date,
  ) => {
    const [row] = await db
      .insert(screens)
      .values({
        clientId,
        restaurantId,
        name,
        xiboDisplayId: n,
        xiboDisplayGroupId: clientId ? 20 + n : null,
        xiboPlaylistId: clientId ? 30 + n : null,
        lastSeenAt,
        online: true,
        mediaStatus: "up_to_date",
      })
      .returning();
    return row!.id;
  };
  ids.screen1 = await screen(f.ids.A, ids.resto1, NAMES.screen1, 1, NOW);
  ids.screen2 = await screen(
    f.ids.A,
    ids.resto2,
    NAMES.screen2,
    2,
    new Date(NOW.getTime() - 3 * HOUR),
  );
  ids.screen9 = await screen(
    null,
    null,
    NAMES.screen9,
    9,
    new Date(NOW.getTime() - 5 * 60_000),
  );
  ids.screenB = await screen(f.ids.B, ids.restoB, NAMES.screenB, 4, NOW);
  for (const [clientId, screenId] of [
    [f.ids.A, ids.screen1],
    [f.ids.B, ids.screenB],
  ] as const) {
    await db.insert(jobs).values({
      type: "prepare_screen",
      clientId,
      status: "succeeded",
      payload: { screenId },
      createdByRole: "admin",
      createdAt: new Date(NOW.getTime() - 48 * HOUR),
      finishedAt: new Date(NOW.getTime() - 48 * HOUR),
    });
  }
  // Préparation de l'écran 2 en échec (étapes écrites par le worker).
  await db.insert(jobs).values({
    type: "prepare_screen",
    clientId: f.ids.A,
    status: "failed",
    payload: { screenId: ids.screen2 },
    createdByRole: "admin",
    attempts: 3,
    error: "Timeout",
    currentStep: "playlist",
    steps: [
      {
        key: "folder",
        label: "Dossier du client dans Xibo",
        status: "succeeded",
      },
      {
        key: "displayGroup",
        label: "Groupe d'écrans dédié",
        status: "succeeded",
      },
      { key: "playlist", label: "Playlist dédiée", status: "failed" },
      {
        key: "layout",
        label: "Mise en page plein écran publiée",
        status: "pending",
      },
    ],
    createdAt: new Date("2026-11-26T09:00:00Z"),
    finishedAt: new Date("2026-11-26T09:05:00Z"),
  });

  const addMedia = async (
    clientId: string,
    name: string,
    extra: Partial<typeof media.$inferInsert> = {},
  ) =>
    (
      await db
        .insert(media)
        .values({
          clientId,
          name,
          type: "image",
          sizeBytes: 2_500_000,
          mimeType: "image/png",
          xiboMediaId: 11,
          ...extra,
        })
        .returning()
    )[0]!.id;
  ids.picture = await addMedia(f.ids.A, NAMES.picture);
  ids.video = await addMedia(f.ids.A, NAMES.video, {
    type: "video",
    mimeType: "video/mp4",
    xiboMediaId: 12,
    durationMs: 20_000,
  });
  ids.pictureB = await addMedia(f.ids.B, NAMES.pictureB, { xiboMediaId: 13 });
  await db
    .insert(screenItems)
    .values({ screenId: ids.screen1, mediaId: ids.picture, position: 0 });
  await db
    .insert(screenItems)
    .values({ screenId: ids.screen1, mediaId: ids.video, position: 1 });
  await db.insert(jobs).values({
    type: "publish",
    clientId: f.ids.A,
    status: "succeeded",
    payload: { screenId: ids.screen1 },
    steps: [
      { key: "sent", label: "Envoyée au serveur", status: "succeeded" },
      {
        key: "downloaded",
        label: "Téléchargée par l'écran",
        status: "succeeded",
      },
      {
        key: "confirmed",
        label: "Affichage confirmé par capture",
        status: "succeeded",
      },
    ],
    createdAt: new Date(NOW.getTime() - HOUR),
    finishedAt: new Date(NOW.getTime() - HOUR),
  });

  // Campagnes : une en cours de semaine (tous les jours 18:00 → 20:00), une terminée, une de B.
  const campaign = async (
    clientId: string,
    name: string,
    mediaId: string,
    screenId: string,
    extra: Partial<typeof campaigns.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(campaigns)
      .values({
        clientId,
        name,
        mode: "replace",
        frequency: "daily",
        startTime: "18:00",
        endTime: "20:00",
        startDate: "2026-01-01",
        ...extra,
      })
      .returning();
    await db
      .insert(campaignMedia)
      .values({ campaignId: row!.id, mediaId, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    return row!.id;
  };
  ids.campaign = await campaign(
    f.ids.A,
    NAMES.campaign,
    ids.picture,
    ids.screen1,
  );
  await campaign(f.ids.A, NAMES.oldCampaign, ids.picture, ids.screen2, {
    startDate: "2026-10-01",
    endDate: "2026-10-31",
  });
  ids.campaignB = await campaign(
    f.ids.B,
    NAMES.campaignB,
    ids.pictureB,
    ids.screenB,
  );

  // Diffusions express : une en cours (10:00 → 13:00), une terminée hier.
  const broadcast = async (
    clientId: string,
    mediaId: string,
    screenId: string,
    values: Partial<typeof expressBroadcasts.$inferInsert>,
  ) => {
    const [row] = await db
      .insert(expressBroadcasts)
      .values({
        clientId,
        mediaId,
        status: "active",
        startsAt: new Date("2026-11-26T09:00:00Z"),
        endsAt: new Date("2026-11-26T12:00:00Z"),
        xiboEventId: 70,
        ...values,
      })
      .returning();
    await db
      .insert(expressBroadcastScreens)
      .values({ broadcastId: row!.id, screenId });
  };
  await broadcast(f.ids.A, ids.picture, ids.screen1, {});
  await broadcast(f.ids.A, ids.picture, ids.screen2, {
    status: "ended",
    startsAt: new Date("2026-11-25T17:00:00Z"),
    endsAt: new Date("2026-11-25T18:00:00Z"),
    xiboEventId: 71,
  });
  await broadcast(f.ids.B, ids.pictureB, ids.screenB, { xiboEventId: 72 });

  // Alertes : écran hors ligne, publication en échec (commerçant) ; écart avec Xibo (équipe Tevee).
  await db.insert(alerts).values([
    {
      clientId: f.ids.A,
      type: "screen_offline",
      level: "critical",
      message: "Display 2 offline",
      targetType: "screen",
      targetId: ids.screen2,
      details: { screenId: ids.screen2 },
      createdAt: new Date("2026-11-26T08:30:00Z"),
    },
    {
      clientId: f.ids.A,
      type: "job_failed",
      message: "HTTP 500 /api/schedule",
      targetType: "screen",
      targetId: ids.screen1,
      details: { jobType: "publish", screenId: ids.screen1 },
      createdAt: new Date("2026-11-26T09:00:00Z"),
    },
    {
      clientId: f.ids.A,
      type: "reconcile_drift",
      level: "warning",
      adminOnly: true,
      message: "Widget 12 missing from playlist 31",
      targetType: "reconcile",
      targetId: `${ids.screen1}:widget`,
      details: {
        screenId: ids.screen1,
        kind: "widget_missing",
        mediaName: NAMES.picture,
        missing: 1,
        expectedCount: 2,
      },
      createdAt: new Date("2026-11-26T09:30:00Z"),
    },
  ]);
  await db.insert(auditLog).values([
    {
      actorUserId: f.ids.admin,
      clientId: f.ids.A,
      action: "screen.assign",
      targetType: "screen",
      targetId: ids.screen1,
      createdAt: new Date(NOW.getTime() - 50 * HOUR),
    },
    {
      actorUserId: f.ids.admin,
      clientId: f.ids.A,
      actingAsClientId: f.ids.A,
      action: "space.open",
      targetType: "client",
      targetId: f.ids.A,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
    },
  ]);
});

// --- Personnes ---------------------------------------------------------------

type Locale = "fr" | "en";
type Who = "merchant" | "manager" | "adminSpace" | "admin";

async function login(who: "admin" | "a") {
  ipCounter += 1;
  state.headers = await f.login(who, `203.0.113.${ipCounter % 250}`);
}
async function setLocale(userId: string, locale: Locale) {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
}
async function becomes(who: Who, locale: Locale) {
  const { db } = f.handle;
  if (who === "merchant" || who === "manager") {
    await setLocale(f.ids.userA, locale);
    if (who === "manager") {
      await db
        .update(users)
        .set({ limitedToRestaurants: true })
        .where(eq(users.id, f.ids.userA));
      await db
        .insert(userRestaurants)
        .values({
          userId: f.ids.userA,
          restaurantId: ids.resto1,
          clientId: f.ids.A,
        });
    }
    await login("a");
    return;
  }
  await setLocale(f.ids.admin, locale);
  await login("admin");
  if (who === "adminSpace") {
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    await getAuthService().openClientSpace(session, f.ids.A);
  }
}

// --- Rendu ---------------------------------------------------------------------

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
async function render(load: () => Promise<unknown>): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
type Search = Record<string, string>;
type PageModule = {
  default: (props: never) => unknown;
  generateMetadata?: () => Promise<{ title?: unknown }>;
};
interface Rendered {
  html: string;
  title: string;
}
async function renderPage(
  load: () => Promise<PageModule>,
  params: Search = {},
  searchParams: Search = {},
): Promise<Rendered> {
  const mod = await load();
  const html = await render(async () =>
    mod.default({
      params: Promise.resolve(params),
      searchParams: Promise.resolve(searchParams),
    } as never),
  );
  const title = mod.generateMetadata
    ? String((await mod.generateMetadata()).title ?? "")
    : "";
  return { html, title };
}

/**
 * Réponse du formulaire du lien (T160) : erreur de mot de passe (message du
 * serveur, dans la langue de la page) ou connexion impossible après l'accord.
 */
type InvitationAnswer =
  | { status: "password"; field: "new" | "confirm"; message: MessageRef }
  | { status: "signInFailed" };

/**
 * Un état du lien d'invitation tel que la page l'affiche une fois le jeton lu
 * (composant de la page, langue de la requête), avec le titre d'onglet de la page.
 */
async function renderInvitationPanel(
  view:
    | {
        state:
          | "inconnue"
          | "expiree"
          | "utilisee"
          | "remplacee"
          | "indisponible"
          | "sans_lien";
      }
    | { state: "valide"; name: string; email: string },
  answer?: InvitationAnswer,
): Promise<Rendered> {
  const { InvitationPanel } = await import("./invitation/invitation-client");
  const { invitationMetadata } = await import("./invitation/screen");
  const { PASSWORD_MIN_LENGTH } = await import("@/server/auth/better-auth");
  const { getRequestLocale } = await import("@/server/i18n/request");
  const { translate, translateRef } = await import("@/i18n");
  const locale = await getRequestLocale();
  const state =
    answer === undefined
      ? ({ status: "idle" } as const)
      : answer.status === "password"
        ? {
            status: "password" as const,
            field: answer.field,
            message: translateRef(locale, answer.message),
          }
        : {
            status: "signInFailed" as const,
            message: translate(locale, "invitation.signInFailed"),
          };
  const html = await render(async () =>
    InvitationPanel({
      locale,
      minLength: PASSWORD_MIN_LENGTH,
      view: view.state === "valide" ? { ...view, locale } : view,
      state,
      token: "",
      pending: false,
      action: () => undefined,
    }),
  );
  const title = String((await invitationMetadata()).title ?? "");
  return { html, title };
}

/**
 * Équipe Tevee (T152b) : autres membres (actif avec mot de passe, invité en
 * attente, désactivé, invitation en échec), créés par le moteur de la page
 * une seule fois par test, puis la page rendue avec l'envoi d'e-mails réglé
 * (« on »), non réglé (« off ») ou pas encore connu ; le réglage d'avant est
 * remis après le rendu.
 */
async function renderTeamPage(
  email: "on" | "off" | "unknown",
  searchParams: (off: string) => Search = () => ({}),
): Promise<Rendered> {
  const { db } = f.handle;
  const before = await db.select().from(serviceState);
  const setEmail = async (enabled: boolean | null) => {
    await db.delete(serviceState);
    if (enabled !== null)
      await db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
  };
  try {
    const [seeded] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "member-c@example.com"));
    let off = seeded?.id ?? "";
    if (!seeded) {
      const { getAuthService, getTeamService } = await import(
        "@/server/auth/next"
      );
      const { ctx } = (await getAuthService().getSession(state.headers))!;
      const team = getTeamService();
      await setEmail(true);
      await team.createMemberWithInitialPassword(ctx, {
        name: NAMES.teamActive,
        email: "member-a@example.com",
      });
      await team.inviteMember(ctx, {
        name: NAMES.teamInvited,
        email: "member-b@example.com",
      });
      off = (
        await team.createMemberWithInitialPassword(ctx, {
          name: NAMES.teamOff,
          email: "member-c@example.com",
        })
      ).user.id;
      await team.deactivateMember(ctx, { userId: off });
      const failed = await team.inviteMember(ctx, {
        name: NAMES.teamFailed,
        email: "member-d@example.com",
      });
      await db
        .update(invitations)
        .set({
          emailStatus: "failed",
          emailAttempts: 3,
          emailLastError: "SMTP timeout",
        })
        .where(eq(invitations.id, failed.invitationId));
    }
    await setEmail(email === "unknown" ? null : email === "on");
    return await renderPage(
      () => import("./admin/equipe/page"),
      {},
      searchParams(off),
    );
  } finally {
    await db.delete(serviceState);
    if (before.length > 0) await db.insert(serviceState).values(before);
  }
}

/** Réponses du formulaire du lien rendues par le test de langue (T160). */
const INVITATION_ANSWERS: [string, InvitationAnswer][] = [
  [
    "invitation mot de passe trop court",
    {
      status: "password",
      field: "new",
      message: { key: "error.password.tooShort", params: { min: 12 } },
    },
  ],
  [
    "invitation mot de passe trop long",
    {
      status: "password",
      field: "new",
      message: { key: "error.password.tooLong", params: { max: 128 } },
    },
  ],
  [
    "invitation mot de passe trop simple",
    {
      status: "password",
      field: "new",
      message: { key: "error.password.tooSimple" },
    },
  ],
  [
    "invitation confirmation différente",
    {
      status: "password",
      field: "confirm",
      message: { key: "error.password.confirmMismatch" },
    },
  ],
  ["invitation connexion impossible", { status: "signInFailed" }],
];

/**
 * Chaque route de src/app (dossier relatif, sans « page.tsx ») → ses rendus.
 * `who` : les personnes qui voient la page ; une page ajoutée sans entrée ici
 * fait échouer le test de couverture.
 */
type Variant = { name: string; render: () => Promise<Rendered> };
const ROUTES: Record<
  string,
  { who: Who[] | "anonymous" | "redirect"; variants: () => Variant[] }
> = {
  "": { who: "redirect", variants: () => [] },
  connexion: {
    who: "anonymous",
    variants: () => [
      {
        name: "connexion",
        render: () => renderPage(() => import("./connexion/page")),
      },
    ],
  },
  // Lien d'invitation (T107b2), page publique. Rendue sur le serveur, elle
  // montre « vérification du lien » (le jeton est lu ensuite dans le
  // navigateur) ; les états lus ensuite (lien inconnu, formulaire du mot de
  // passe) sont rendus par le même composant, dans la langue de la requête.
  invitation: {
    who: "anonymous",
    variants: () => [
      {
        name: "invitation",
        render: () => renderPage(() => import("./invitation/page")),
      },
      {
        name: "invitation lien inconnu",
        render: () => renderInvitationPanel({ state: "inconnue" }),
      },
      {
        name: "invitation formulaire",
        render: () =>
          renderInvitationPanel({
            state: "valide",
            name: NAMES.userA,
            email: "owner-a@example.com",
          }),
      },
      // T160 : les autres états du lien et les erreurs du formulaire.
      ...(
        [
          ["invitation lien expiré", "expiree"],
          ["invitation lien utilisé", "utilisee"],
          ["invitation lien remplacé", "remplacee"],
          ["invitation indisponible", "indisponible"],
          ["invitation sans lien", "sans_lien"],
        ] as const
      ).map(([name, state]) => ({
        name,
        render: () => renderInvitationPanel({ state }),
      })),
      ...INVITATION_ANSWERS.map(([name, answer]) => ({
        name,
        render: () =>
          renderInvitationPanel(
            {
              state: "valide",
              name: NAMES.userA,
              email: "owner-a@example.com",
            },
            answer,
          ),
      })),
    ],
  },
  "invitation/[jeton]": {
    who: "anonymous",
    variants: () => [
      {
        name: "invitation ancien lien",
        render: () =>
          renderPage(() => import("./invitation/[jeton]/page"), {
            jeton: "ancien-jeton",
          }),
      },
    ],
  },
  "(client)/ecrans": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "ecrans",
        render: () => renderPage(() => import("./(client)/ecrans/page")),
      },
      {
        name: "ecrans?restaurant",
        render: () =>
          renderPage(
            () => import("./(client)/ecrans/page"),
            {},
            { restaurant: ids.resto1 },
          ),
      },
    ],
  },
  "(client)/ecrans/[id]": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "ecran",
        render: () =>
          renderPage(() => import("./(client)/ecrans/[id]/page"), {
            id: ids.screen1,
          }),
      },
    ],
  },
  "(client)/mediatheque": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "mediatheque",
        render: () => renderPage(() => import("./(client)/mediatheque/page")),
      },
    ],
  },
  "(client)/campagnes": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      ...["", "en-diffusion", "programmees", "terminees"].map((onglet) => ({
        name: `campagnes ${onglet}`,
        render: () =>
          renderPage(
            () => import("./(client)/campagnes/page"),
            {},
            onglet ? { onglet } : {},
          ),
      })),
      // Onglet vide pour un restaurant choisi (message « … at Restaurant 1 »).
      {
        name: "campagnes terminees restaurant 1",
        render: () =>
          renderPage(
            () => import("./(client)/campagnes/page"),
            {},
            { onglet: "terminees", restaurant: ids.resto1 },
          ),
      },
    ],
  },
  "(client)/campagnes/nouvelle": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "campagne nouvelle",
        render: () =>
          renderPage(() => import("./(client)/campagnes/nouvelle/page")),
      },
    ],
  },
  "(client)/campagnes/[id]/modifier": {
    who: ["merchant", "adminSpace"],
    variants: () => [
      {
        name: "campagne modifier",
        render: () =>
          renderPage(() => import("./(client)/campagnes/[id]/modifier/page"), {
            id: ids.campaign,
          }),
      },
    ],
  },
  "(client)/diffusion-express": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "diffusion express",
        render: () =>
          renderPage(() => import("./(client)/diffusion-express/page")),
      },
    ],
  },
  "(client)/planning": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "planning",
        render: () => renderPage(() => import("./(client)/planning/page")),
      },
      {
        name: "planning semaine +1",
        render: () =>
          renderPage(
            () => import("./(client)/planning/page"),
            {},
            { semaine: "1" },
          ),
      },
    ],
  },
  "(client)/alertes": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "alertes",
        render: () => renderPage(() => import("./(client)/alertes/page")),
      },
    ],
  },
  "(client)/reglages": {
    who: ["merchant", "manager", "adminSpace"],
    variants: () => [
      {
        name: "reglages",
        render: () => renderPage(() => import("./(client)/reglages/page")),
      },
    ],
  },
  admin: {
    who: ["admin"],
    variants: () => [
      { name: "admin", render: () => renderPage(() => import("./admin/page")) },
      {
        name: "admin?q",
        render: () =>
          renderPage(() => import("./admin/page"), {}, { q: "Zzz" }),
      },
    ],
  },
  "admin/clients": {
    who: ["admin"],
    variants: () => [
      {
        name: "admin clients",
        render: () => renderPage(() => import("./admin/clients/page")),
      },
    ],
  },
  "admin/clients/[id]": {
    who: ["admin"],
    variants: () => [
      {
        name: "admin client",
        render: () =>
          renderPage(() => import("./admin/clients/[id]/page"), {
            id: f.ids.A,
          }),
      },
    ],
  },
  "admin/ecrans/[id]": {
    who: ["admin"],
    variants: () => [
      {
        name: "admin écran non attribué",
        render: () =>
          renderPage(() => import("./admin/ecrans/[id]/page"), {
            id: ids.screen9,
          }),
      },
      {
        name: "admin écran prêt",
        render: () =>
          renderPage(() => import("./admin/ecrans/[id]/page"), {
            id: ids.screen1,
          }),
      },
      {
        name: "admin écran préparation en échec",
        render: () =>
          renderPage(() => import("./admin/ecrans/[id]/page"), {
            id: ids.screen2,
          }),
      },
    ],
  },
  "admin/ecarts": {
    who: ["admin"],
    variants: () => [
      {
        name: "admin ecarts",
        render: () => renderPage(() => import("./admin/ecarts/page")),
      },
    ],
  },
  "admin/equipe": {
    who: ["admin"],
    variants: () => [
      { name: "admin equipe", render: () => renderTeamPage("on") },
      {
        name: "admin equipe membre desactive",
        render: () =>
          renderTeamPage("on", (off) => ({
            resultat: "desactive",
            compte: off,
          })),
      },
      {
        name: "admin equipe erreur",
        render: () => renderTeamPage("on", () => ({ erreur: "dernier" })),
      },
      {
        name: "admin equipe envoi non regle",
        render: () => renderTeamPage("off"),
      },
      {
        name: "admin equipe envoi inconnu",
        render: () => renderTeamPage("unknown"),
      },
    ],
  },
  "admin/journal": {
    who: ["admin"],
    variants: () => [
      {
        name: "admin journal",
        render: () => renderPage(() => import("./admin/journal/page")),
      },
    ],
  },
};

async function listPageRoutes(
  dir = path.join(process.cwd(), "src/app"),
  prefix = "",
): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory())
      found.push(
        ...(await listPageRoutes(
          path.join(dir, entry.name),
          prefix ? `${prefix}/${entry.name}` : entry.name,
        )),
      );
    else if (entry.name === "page.tsx") found.push(prefix);
  }
  return found;
}

// --- Vérifications -------------------------------------------------------------

/** Texte montré ou lu : texte visible + attributs lus (aria-label, placeholder, title, alt). */
function shownText(html: string): string {
  const attributes = [
    ...html.matchAll(/ (?:aria-label|placeholder|title|alt)="([^"]*)"/g),
  ].map((m) => m[1]);
  const body = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, " ")
    .replace(/<\/?(time|a|strong|span|code|b|em)\b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ");
  return [body, ...attributes]
    .join(" \n ")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ");
}
/** Texte sans les noms saisis ni « Français » (nom de la langue dans le sélecteur, écrit dans sa langue). */
function withoutUserContent(text: string): string {
  let out = text.replace(/Français/g, "");
  for (const name of Object.values(NAMES)) out = out.split(name).join("");
  return out;
}

/** Morceaux fixes (≥ 4 caractères) des textes français qui diffèrent de leur version anglaise. */
const FRENCH_PIECES: { key: string; text: string }[] = (() => {
  const pairs: [string, string, string][] = [
    ...(Object.keys(fr) as MessageKey[]).map((k): [string, string, string] => [
      k,
      fr[k],
      en[k],
    ]),
    ...(Object.keys(adminFr) as AdminKey[]).map(
      (k): [string, string, string] => [k, adminFr[k], adminEn[k]],
    ),
  ];
  // Un morceau français qui est aussi, tel quel, un texte anglais entier du dictionnaire
  // (ex. « Design », nom de repli d'un visuel en français et titre anglais du
  // récapitulatif express) est de l'anglais correct : il ne prouve rien.
  const englishValues = new Set<string>(
    [...Object.values(en), ...Object.values(adminEn)].map((v) => v.trim()),
  );
  const pieces: { key: string; text: string }[] = [];
  for (const [key, french, english] of pairs) {
    if (french === english) continue;
    for (const piece of french.split(/\{\w+\}/)) {
      const text = piece.trim();
      if (text.length < 4 || english.includes(text) || englishValues.has(text))
        continue;
      pieces.push({ key, text });
    }
  }
  return pieces;
})();

const FRENCH_LETTERS = /[àâçéèêëîïôûùüÿœæ«»]/gi;
/** Mots français courants, en mot entier (les noms saisis sont neutres : pas de faux positif). */
const FRENCH_WORDS =
  /(?<![\p{L}\p{N}])(écrans?|aucune?|enregistrer|campagnes?|le|la|les|des|du|une|est|pour|avec|sur|dans|vos|votre|pas|aux|ou|et|modifier|supprimer|publier|réglages|médiathèque|alertes|semaine|jusqu|heure)(?![\p{L}\p{N}])/giu;

const FRENCH_SPACING = /(?<=\S) [:;?!](?=\s|$)/g;

function frenchFound(text: string): string[] {
  const shown = withoutUserContent(text);
  const problems: string[] = [];
  for (const { key, text: piece } of FRENCH_PIECES)
    if (shown.includes(piece)) problems.push(`« ${piece} » (${key})`);
  for (const letter of shown.match(FRENCH_LETTERS) ?? []) {
    const at = shown.indexOf(letter);
    problems.push(
      `lettre « ${letter} » dans « …${shown.slice(Math.max(0, at - 40), at + 40)}… »`,
    );
  }
  for (const word of shown.match(FRENCH_WORDS) ?? []) {
    const at = shown.indexOf(word);
    problems.push(
      `mot « ${word} » dans « …${shown.slice(Math.max(0, at - 40), at + 40)}… »`,
    );
  }
  // Typographie française : espace avant « : ; ? ! » (« Enregistrer : Bastille »).
  for (const match of text.matchAll(FRENCH_SPACING)) {
    const at = match.index ?? 0;
    problems.push(
      `espace avant « ${match[0].trim()} » dans « …${text.slice(Math.max(0, at - 40), at + 40)}… »`,
    );
  }
  return [...new Set(problems)];
}

/** Aucun mot de Xibo ni code HTTP ni chemin d'API, dans tout le HTML (attributs compris). */
const TECHNICAL =
  /xibo|HTTP\s?\d{3}|\/api\/(library|schedule|playlist|display)/i;

async function renderAll(
  whoList: Who[] | "anonymous",
  locale: Locale,
): Promise<{ route: string; name: string; who: string; page: Rendered }[]> {
  const out: { route: string; name: string; who: string; page: Rendered }[] =
    [];
  for (const [route, spec] of Object.entries(ROUTES)) {
    if (spec.who === "redirect") continue;
    if (
      whoList === "anonymous"
        ? spec.who !== "anonymous"
        : spec.who === "anonymous"
    )
      continue;
    for (const who of whoList === "anonymous"
      ? ["anonymous" as const]
      : whoList) {
      if (who !== "anonymous" && !(spec.who as Who[]).includes(who)) continue;
      if (who === "anonymous") {
        state.headers = new Headers();
        state.cookieLocale = locale;
      } else {
        await becomes(who, locale);
      }
      for (const variant of spec.variants())
        out.push({
          route,
          name: variant.name,
          who,
          page: await variant.render(),
        });
      if (who === "manager") {
        await f.handle.db.delete(userRestaurants);
        await f.handle.db.update(users).set({ limitedToRestaurants: false });
      }
    }
  }
  return out;
}

function expectEnglish(
  rendered: { route: string; name: string; who: string; page: Rendered }[],
) {
  expect(rendered.length).toBeGreaterThan(0);
  const problems: string[] = [];
  for (const { name, who, page } of rendered) {
    const label = `${who} / ${name}`;
    if (page.html.startsWith("→") || page.html === "404") {
      problems.push(`${label} : pas rendue (${page.html})`);
      continue;
    }
    for (const p of frenchFound(shownText(page.html)))
      problems.push(`${label} : ${p}`);
    for (const p of frenchFound(page.title))
      problems.push(`${label} (titre d'onglet « ${page.title} ») : ${p}`);
  }
  expect(problems).toEqual([]);
}

// --- Tests ---------------------------------------------------------------------

describe("T16c2 : toutes les pages sont couvertes", () => {
  it("chaque page.tsx de src/app a une entrée dans la liste des pages vérifiées (et inversement)", async () => {
    const routes = (await listPageRoutes()).sort();
    expect(routes.length).toBeGreaterThanOrEqual(18);
    expect(routes).toEqual(Object.keys(ROUTES).sort());
  });

  it("le contrôle du texte français est assez large (dictionnaires du commerçant et de l'équipe Tevee)", () => {
    expect(FRENCH_PIECES.length).toBeGreaterThan(1000);
    // Les outils détectent bien du français (garde-fou contre un test qui ne vérifierait rien).
    expect(frenchFound("Aucun écran")).not.toEqual([]);
    expect(frenchFound(`Shop A ${fr["nav.client.screens"]}`)).not.toEqual([]);
    expect(frenchFound("the screen is on")).toEqual([]);
    expect(frenchFound("Save : Restaurant 1")).not.toEqual([]);
    expect(frenchFound("Save: Restaurant 1")).toEqual([]);
  });
});

describe("T16c2 : personne réglée en anglais — aucune trace de français", () => {
  it("commerçant : toutes les pages de son espace", async () => {
    const rendered = await renderAll(["merchant"], "en");
    expectEnglish(rendered);
    const ecrans = rendered.find((r) => r.name === "ecrans")!.page.html;
    expect(ecrans).toContain(NAMES.screen1);
    const campagnes = rendered.find((r) => r.name === "campagnes ")!.page.html;
    expect(campagnes).toContain(NAMES.campaign);
    const express = rendered.find((r) => r.name === "diffusion express")!.page
      .html;
    expect(shownText(express)).toContain(en["expressStatus.live"]);
    expect(rendered.find((r) => r.name === "alertes")!.page.html).toContain(
      NAMES.screen2,
    );
    expect(rendered.find((r) => r.name === "mediatheque")!.page.html).toContain(
      NAMES.picture,
    );
    // Reprise T16b2 : « … on screens at {restaurant} » (et non « on the X screens »).
    const emptyAt = rendered.find((r) => r.name === "campagnes terminees restaurant 1")!.page.html;
    expect(shownText(emptyAt)).toContain("No finished campaigns on screens at Restaurant 1.");
  });

  it("gérant limité au Restaurant 1 : toutes les pages de son espace, rien du Restaurant 2", async () => {
    const rendered = await renderAll(["manager"], "en");
    expectEnglish(rendered);
    for (const { name, page } of rendered)
      expect(page.html, name).not.toContain(NAMES.screen2);
  });

  it("admin dans l'espace d'un client : bandeau « ouvrir l'espace » et pages en anglais", async () => {
    const rendered = await renderAll(["adminSpace"], "en");
    expectEnglish(rendered);
    for (const { name, page } of rendered) {
      expect(shownText(page.html), name).toContain(NAMES.clientA);
      expect(page.html, name).toContain(en["banner.label"]);
    }
  });

  it("pages admin : vue d'ensemble, clients, fiche client, écran (attribution, préparation), écarts, journal, choix de la langue", async () => {
    const rendered = await renderAll(["admin"], "en");
    expectEnglish(rendered);
    const { default: Layout } = await import("./admin/layout");
    const layout = await render(async () => Layout({ children: "x" } as never));
    expect(frenchFound(shownText(layout))).toEqual([]);
    expect(shownText(layout)).toContain(en["language.legend"]);
  });

  it("page Équipe Tevee (T152b) : membres actif, invité, désactivé, invitation en échec, envoi d'e-mails réglé ou non, en anglais puis en français", async () => {
    const shown = (rendered: { name: string; page: Rendered }[], name: string) =>
      shownText(rendered.find((r) => r.name === name)!.page.html);
    const team = (await renderAll(["admin"], "en")).filter(
      (r) => r.route === "admin/equipe",
    );
    expect(team.map((r) => r.name)).toHaveLength(5);
    expectEnglish(team);
    const main = shown(team, "admin equipe");
    for (const name of [
      NAMES.admin,
      NAMES.teamActive,
      NAMES.teamInvited,
      NAMES.teamOff,
      NAMES.teamFailed,
    ])
      expect(main, name).toContain(name);
    for (const key of [
      "admin.team.title",
      "admin.team.you",
      "admin.team.selfNote",
      "admin.team.inactive",
      "admin.team.reactivate",
      "admin.team.deactivate",
      "admin.invitation.state.echec",
      "admin.team.invitationNone",
      "admin.team.new.invite",
    ] as const)
      expect(main, key).toContain(adminEn[key]);
    expect(main).toContain("Reason: SMTP timeout");
    expect(shown(team, "admin equipe membre desactive")).toContain(
      `${NAMES.teamOff} is deactivated`,
    );
    expect(shown(team, "admin equipe erreur")).toContain(
      adminEn["admin.error.teamLastActiveAdmin"],
    );
    const off = shown(team, "admin equipe envoi non regle");
    expect(off).toContain(adminEn["admin.team.emailOff"]);
    expect(off).toContain(adminEn["admin.team.resendEmailOff"]);
    expect(shown(team, "admin equipe envoi inconnu")).toContain(
      adminEn["admin.team.emailUnknown"],
    );

    // Même page pour un admin réglé en français : textes français, bien repérés.
    await becomes("admin", "fr");
    for (const variant of ROUTES["admin/equipe"]!.variants()) {
      const page = await variant.render();
      expect(page.title, variant.name).toBe(adminFr["admin.meta.team"]);
      expect(shownText(page.html), variant.name).toContain(
        adminFr["admin.team.title"],
      );
      expect(frenchFound(shownText(page.html)), variant.name).not.toEqual([]);
    }
  });

  it("pages publiques : connexion et lien d'invitation (langue choisie avant de se connecter, dans le cookie)", async () => {
    const rendered = await renderAll("anonymous", "en");
    expectEnglish(rendered);
    const shown = (name: string) =>
      shownText(rendered.find((r) => r.name === name)!.page.html);
    for (const name of ["invitation", "invitation ancien lien"])
      expect(shown(name), name).toContain(en["invitation.loading"]);
    expect(shown("invitation lien inconnu")).toContain(
      en["invitation.unknown.title"],
    );
    expect(shown("invitation formulaire")).toContain(en["invitation.submit"]);
    // T160 : autres états du lien et erreurs du formulaire, en anglais.
    for (const [name, key] of [
      ["invitation lien expiré", "invitation.expired.title"],
      ["invitation lien utilisé", "invitation.used.title"],
      ["invitation lien remplacé", "invitation.replaced.title"],
      ["invitation indisponible", "invitation.unavailable"],
      ["invitation sans lien", "invitation.noLink.title"],
      ["invitation mot de passe trop simple", "error.password.tooSimple"],
      ["invitation confirmation différente", "error.password.confirmMismatch"],
      ["invitation connexion impossible", "invitation.signInFailed"],
    ] as const)
      expect(shown(name), name).toContain(en[key]);
    // T210 : le titre « sans lien » est aussi un morceau de son texte ; le
    // `<h1>` lui-même est donc comparé (un seul, texte exact).
    const noLinkHtml = rendered.find((r) => r.name === "invitation sans lien")!
      .page.html;
    expect(
      [...noLinkHtml.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => m[1]),
    ).toEqual([en["invitation.noLink.title"]]);
    expect(shown("invitation mot de passe trop court")).toContain(
      en["error.password.tooShort"].replace("{min}", "12"),
    );
    expect(shown("invitation mot de passe trop long")).toContain(
      en["error.password.tooLong"].replace("{max}", "128"),
    );
    for (const [name] of INVITATION_ANSWERS)
      expect(shown(name), name).not.toContain(en["invitation.loading"]);
    expect(rendered.find((r) => r.name === "invitation")!.page.title).toBe(
      en["meta.invitation"],
    );
  });

  it("`<html lang>` suit la langue de la personne (connectée ou non)", async () => {
    const { default: RootLayout } = await import("./layout");
    const lang = async () =>
      /<html lang="(\w+)"/.exec(
        await render(async () =>
          RootLayout({ params: Promise.resolve({}), children: "x" } as never),
        ),
      )?.[1];
    for (const who of ["merchant", "admin", "adminSpace"] as const) {
      await becomes(who, "en");
      expect(await lang(), who).toBe("en");
      await becomes(who, "fr");
      expect(await lang(), who).toBe("fr");
    }
    state.headers = new Headers();
    state.cookieLocale = "en";
    expect(await lang()).toBe("en");
  });
});

describe("T16c2 : aucun mot de Xibo ni code HTTP côté commerçant, dans les deux langues", () => {
  for (const locale of ["en", "fr"] as const) {
    it(`commerçant et gérant en ${locale}`, async () => {
      const rendered = [
        ...(await renderAll(["merchant", "manager"], locale)),
        ...(await renderAll("anonymous", locale)),
      ];
      for (const { who, name, page } of rendered) {
        expect(
          page.html.startsWith("→") || page.html === "404",
          `${who} / ${name} rendue`,
        ).toBe(false);
        expect(page.html, `${who} / ${name}`).not.toMatch(TECHNICAL);
        expect(page.title, `${who} / ${name}`).not.toMatch(TECHNICAL);
        // Isolation : rien du client B.
        for (const secret of [
          NAMES.clientB,
          NAMES.screenB,
          NAMES.pictureB,
          NAMES.campaignB,
          NAMES.restoB,
        ]) {
          expect(page.html, `${who} / ${name}`).not.toContain(secret);
        }
        // Garde-fou du détecteur : chaque page française est bien repérée comme française.
        if (locale === "fr")
          expect(
            frenchFound(shownText(page.html)),
            `${who} / ${name}`,
          ).not.toEqual([]);
      }
    });
  }
});
