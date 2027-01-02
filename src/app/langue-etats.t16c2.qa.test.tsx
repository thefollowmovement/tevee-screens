// QA T16c2 : cas limites de l'anglais. Reprend le harnais de
// langue-toutes-pages.t16c2.test.tsx (même base, mêmes détecteurs de français)
// et ajoute des ÉTATS que ce test ne rend pas : campagne en pause / programmée /
// en suppression / au changement d'heure, diffusion express programmée /
// annulée / remplacée / en échec, publication en échec, écran jamais vu,
// média en suppression, alertes de tous les types ; puis les refus des actions
// serveur (formulaires vides ou invalides, élément d'un autre client) rendus
// en anglais, et les textes construits (pluriels, nombres, « from »).
import { mkdtemp, rm } from "node:fs/promises";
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
import type { MessageKey } from "@/i18n";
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
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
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
  // QA : noms des éléments ajoutés (neutres, jamais traduits).
  screen3: "Screen 3",
  pictureDeleting: "Picture 2",
  paused: "Campaign 2",
  future: "Campaign 3",
  dst: "Campaign 4",
  deleting: "Campaign 5",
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

type Variant = { name: string; render: () => Promise<Rendered> };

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


// --- QA : états supplémentaires --------------------------------------------------

const qa = { screen3: "", pictureDeleting: "", paused: "" };

beforeEach(async () => {
  const { db } = f.handle;
  // Écran jamais vu, prêt, dont la dernière publication a échoué à l'envoi.
  const [s3] = await db
    .insert(screens)
    .values({
      clientId: f.ids.A,
      restaurantId: ids.resto1,
      name: NAMES.screen3,
      xiboDisplayId: 3,
      xiboDisplayGroupId: 23,
      xiboPlaylistId: 33,
      lastSeenAt: null,
      online: false,
      mediaStatus: "out_of_date",
    })
    .returning();
  qa.screen3 = s3!.id;
  await db.insert(jobs).values([
    {
      type: "prepare_screen",
      clientId: f.ids.A,
      status: "succeeded",
      payload: { screenId: qa.screen3 },
      createdByRole: "admin",
      createdAt: new Date(NOW.getTime() - 48 * HOUR),
      finishedAt: new Date(NOW.getTime() - 48 * HOUR),
    },
    {
      type: "publish",
      clientId: f.ids.A,
      status: "failed",
      payload: { screenId: qa.screen3 },
      attempts: 3,
      error: "HTTP 500 /api/playlist/widget",
      currentStep: "sent",
      steps: [
        { key: "sent", label: "Envoyée au serveur", status: "failed" },
        { key: "downloaded", label: "Téléchargée par l'écran", status: "pending" },
        { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" },
      ],
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      finishedAt: new Date(NOW.getTime() - 2 * HOUR),
    },
  ]);
  await db.insert(screenItems).values({ screenId: qa.screen3, mediaId: ids.picture, position: 0 });

  // Média en cours de suppression.
  const [pd] = await db
    .insert(media)
    .values({
      clientId: f.ids.A,
      name: NAMES.pictureDeleting,
      type: "image",
      sizeBytes: 1_000,
      mimeType: "image/jpeg",
      xiboMediaId: 14,
      deletingAt: new Date(NOW.getTime() - 60_000),
    })
    .returning();
  qa.pictureDeleting = pd!.id;

  // Campagnes : en pause, programmée (week-end, toute la journée), au changement
  // d'heure de mars 2027 (Une seule fois 01:00 → 04:00), en cours de suppression.
  const addCampaign = async (name: string, values: Partial<typeof campaigns.$inferInsert>) => {
    const [row] = await db
      .insert(campaigns)
      .values({
        clientId: f.ids.A,
        name,
        mode: "rotation",
        frequency: "daily",
        startTime: "18:00",
        endTime: "20:00",
        startDate: "2026-01-01",
        ...values,
      })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId: ids.video, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId: ids.screen1 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId: qa.screen3 });
    return row!.id;
  };
  qa.paused = await addCampaign(NAMES.paused, { status: "paused" });
  await addCampaign(NAMES.future, {
    frequency: "weekdays",
    weekdays: [6, 7],
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: "2026-12-05",
    endDate: "2027-01-31",
  });
  await addCampaign(NAMES.dst, {
    frequency: "once",
    startTime: "01:00",
    endTime: "04:00",
    startDate: "2027-03-28",
    endDate: "2027-03-28",
  });
  await addCampaign(NAMES.deleting, { deletingAt: new Date(NOW.getTime() - 60_000) });

  // Diffusions express : programmée, arrêtée, remplacée, en échec.
  const addBroadcast = async (values: Partial<typeof expressBroadcasts.$inferInsert>, screenId = qa.screen3) => {
    const [row] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: ids.video,
        status: "ended",
        startsAt: new Date("2026-11-24T09:00:00Z"),
        endsAt: new Date("2026-11-24T10:00:00Z"),
        ...values,
      })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  };
  await addBroadcast({ status: "pending", startsAt: new Date("2026-11-26T10:29:00Z"), endsAt: new Date("2026-11-26T22:30:00Z") });
  await addBroadcast({ status: "cancelled" });
  await addBroadcast({ status: "cancelled", cancelReason: "replaced", startsAt: new Date("2026-11-25T08:00:00Z"), endsAt: new Date("2026-11-25T09:00:00Z") });
  await addBroadcast({ status: "failed", startsAt: new Date("2026-11-23T08:00:00Z"), endsAt: new Date("2026-11-23T09:00:00Z") });
  // Changement d'heure d'octobre : dimanche 25 octobre 2026, 01:30 → 03:30 (heure de Paris).
  await addBroadcast({ status: "ended", startsAt: new Date("2026-10-24T23:30:00Z"), endsAt: new Date("2026-10-25T02:30:00Z") });

  // Alertes de tous les types (commerçant et équipe Tevee), une résolue.
  const alert = (type: string, details: Record<string, unknown>, extra: Partial<typeof alerts.$inferInsert> = {}) => ({
    clientId: f.ids.A,
    type,
    message: `${type} via Xibo HTTP 503 /api/display`,
    targetType: "screen",
    targetId: qa.screen3,
    details,
    createdAt: new Date("2026-11-26T07:00:00Z"),
    ...extra,
  });
  await db.insert(alerts).values([
    alert("job_failed", { jobType: "upload_media", mediaName: NAMES.video }, { targetType: "media", targetId: ids.video }),
    alert("job_failed", { jobType: "delete_media" }, { targetType: "media", targetId: qa.pictureDeleting }),
    alert("job_failed", { jobType: "sync_campaign" }, { targetType: "campaign", targetId: qa.paused }),
    alert("job_failed", { jobType: "sync_express" }, { targetType: "express", targetId: "x" }),
    alert("job_failed", { jobType: "screenshot", screenId: qa.screen3 }),
    alert("job_failed", { jobType: "<script>" }, { targetType: "job", targetId: "j1" }),
    alert("something_new", {}),
    alert("screen_offline", { screenId: qa.screen3 }, { resolved: true, resolvedAt: new Date("2026-11-26T08:00:00Z") } as never),
    alert("screen_missing", { screenId: qa.screen3 }, { adminOnly: true }),
    alert("xibo_unreachable", {}, { adminOnly: true, clientId: null, targetType: null, targetId: null }),
    alert("job_internal_error", {}, { adminOnly: true }),
  ]);
});

const page = (load: () => Promise<PageModule>, params: Search = {}, search: Search = {}) => () =>
  renderPage(load, params, search);

function clientVariants(): Variant[] {
  return [
    { name: "ecrans", render: page(() => import("./(client)/ecrans/page")) },
    { name: "ecran 3 (publication en échec, jamais vu)", render: page(() => import("./(client)/ecrans/[id]/page"), { id: qa.screen3 }) },
    { name: "ecran 2 (préparation en échec)", render: page(() => import("./(client)/ecrans/[id]/page"), { id: ids.screen2 }) },
    { name: "mediatheque (média en suppression)", render: page(() => import("./(client)/mediatheque/page")) },
    ...["", "en-diffusion", "programmees", "terminees"].map((onglet) => ({
      name: `campagnes ${onglet} (pause, programmée, suppression, changement d'heure)`,
      render: page(() => import("./(client)/campagnes/page"), {}, onglet ? { onglet } : {}),
    })),
    ...["en-diffusion", "programmees", ""].map((onglet) => ({
      name: `campagnes ${onglet} restaurant 2 (vide)`,
      render: page(() => import("./(client)/campagnes/page"), {}, { ...(onglet ? { onglet } : {}), restaurant: ids.resto2 }),
    })),
    { name: "campagnes enregistree=creee", render: page(() => import("./(client)/campagnes/page"), {}, { enregistree: "creee" }) },
    { name: "campagne en pause : modifier", render: page(() => import("./(client)/campagnes/[id]/modifier/page"), { id: qa.paused }) },
    { name: "diffusion express (programmée, arrêtée, remplacée, en échec)", render: page(() => import("./(client)/diffusion-express/page")) },
    { name: "planning", render: page(() => import("./(client)/planning/page")) },
    { name: "planning semaine du changement d'heure (mars 2027)", render: page(() => import("./(client)/planning/page"), {}, { semaine: "17" }) },
    { name: "alertes (tous les types)", render: page(() => import("./(client)/alertes/page")) },
    { name: "reglages", render: page(() => import("./(client)/reglages/page")) },
  ];
}

async function renderVariants(variants: Variant[], who: string) {
  const out: { route: string; name: string; who: string; page: Rendered }[] = [];
  for (const v of variants) out.push({ route: "", name: v.name, who, page: await v.render() });
  return out;
}

describe("QA T16c2 : états rares des pages, personne réglée en anglais", () => {
  it("commerçant : écran en échec, campagnes en pause / programmées / en suppression, express arrêtée / remplacée / en échec, alertes de tous types", async () => {
    await becomes("merchant", "en");
    const rendered = await renderVariants(clientVariants(), "merchant");
    expectEnglish(rendered);
    const text = (n: string) => shownText(rendered.find((r) => r.name.startsWith(n))!.page.html);
    // Les états attendus sont bien affichés (sinon ce test ne vérifierait rien).
    const toutes = text("campagnes  (");
    expect(toutes).toContain(NAMES.paused);
    expect(toutes).toContain(en["campaignState.paused"]);
    expect(toutes).toContain(en["campaignState.deleting"]);
    const express = text("diffusion express");
    for (const k of ["expressStatus.cancelled", "expressStatus.replaced", "expressStatus.failed"] as const)
      expect(express, k).toContain(en[k]);
    expect(text("ecran 3")).toContain(NAMES.screen3);
    // Rien de technique côté commerçant (message brut des alertes, chemins d'API).
    for (const r of rendered) expect(r.page.html, r.name).not.toMatch(TECHNICAL);
  });

  it("admin anglophone dans l'espace d'un client dont les comptes sont en français", async () => {
    await setLocale(f.ids.userA, "fr");
    await becomes("adminSpace", "en");
    const rendered = await renderVariants(clientVariants(), "adminSpace");
    expectEnglish(rendered);
    for (const { name, page: p } of rendered) expect(p.html, name).toContain(en["banner.label"]);
  });

  it("gérant anglophone limité au Restaurant 1 : mêmes états, rien du Restaurant 2", async () => {
    await becomes("manager", "en");
    const variants = clientVariants().filter((v) => !v.name.startsWith("ecran 2") && !v.name.includes("restaurant 2"));
    const rendered = await renderVariants(variants, "manager");
    expectEnglish(rendered);
    for (const { name, page: p } of rendered) expect(p.html, name).not.toContain(NAMES.screen2);
  });

  it("pages admin en anglais avec alertes de tous les types (vue d'ensemble, fiche client, écran 3)", async () => {
    await becomes("admin", "en");
    const rendered = await renderVariants(
      [
        { name: "admin", render: page(() => import("./admin/page")) },
        { name: "admin client", render: page(() => import("./admin/clients/[id]/page"), { id: f.ids.A }) },
        { name: "admin écran 3", render: page(() => import("./admin/ecrans/[id]/page"), { id: qa.screen3 }) },
        { name: "admin journal", render: page(() => import("./admin/journal/page")) },
      ],
      "admin",
    );
    // Le message technique d'une alerte est une donnée brute (voulu, T16c1) : retiré avant le contrôle.
    for (const r of rendered) r.page.html = r.page.html.replace(/[a-z_]+ via Xibo HTTP 503 \/api\/display/g, "");
    expectEnglish(rendered);
  });
});

describe("QA T16c2 : refus des actions serveur rendus en anglais", () => {
  const form = (values: Record<string, string | string[]>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
    return fd;
  };
  const allStrings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(allStrings)
        : value && typeof value === "object"
          ? Object.values(value).flatMap(allStrings)
          : [];
  const expectEnglishResult = (label: string, result: unknown) => {
    const strings = allStrings(result).filter((x) => x !== "error" && x !== "ok");
    expect(strings.length, label).toBeGreaterThan(0);
    const problems = strings.flatMap((x) => frenchFound(x).map((p) => `${label} : ${p}`));
    expect(problems).toEqual([]);
  };
  const call = async <T,>(label: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Redirected) return { redirected: error.url } as T;
      throw new Error(`${label} : ${String(error)}`);
    }
  };

  it("commerçant en anglais : formulaires vides ou invalides, éléments d'un autre client, autre onglet", async () => {
    await becomes("merchant", "en");
    const A = f.ids.A;
    const campaigns = await import("./(client)/campagnes/actions");
    const express = await import("./(client)/diffusion-express/actions");
    const settings = await import("./(client)/reglages/actions");
    const editor = await import("./(client)/ecrans/[id]/actions");
    const library = await import("./(client)/mediatheque/actions");
    const idle = { status: "idle" } as never;

    const results: [string, unknown][] = [];
    const push = async (label: string, run: () => Promise<unknown>) => results.push([label, await call(label, run)]);
    await push("campagne vide", () => campaigns.enregistrerCampagne(idle, form({ espaceClientId: A })));
    await push("campagne heures inversées", () =>
      campaigns.enregistrerCampagne(
        idle,
        form({
          espaceClientId: A, name: "X", mediaIds: [ids.picture], screenIds: [ids.screen1], frequency: "daily",
          startTime: "20:00", endTime: "18:00", startDate: "2026-12-01", mode: "replace",
        }),
      ),
    );
    await push("campagne d'un autre client (modifier)", () =>
      campaigns.enregistrerCampagne(idle, form({ espaceClientId: A, campaignId: ids.campaignB, name: "X" })),
    );
    await push("pause campagne d'un autre client", () => campaigns.mettreEnPause(idle, form({ espaceClientId: A, campaignId: ids.campaignB })));
    await push("pause campagne en suppression", () => campaigns.reprendre(idle, form({ espaceClientId: A, campaignId: "zzz" })));
    await push("autre onglet", () => campaigns.supprimer(idle, form({ espaceClientId: f.ids.B, campaignId: ids.campaign })));
    await push("express vide", () => express.lancerDiffusion(idle, form({ espaceClientId: A })));
    await push("express jusqu'à 09:00 (le lendemain)", () =>
      express.lancerDiffusion(idle, form({ espaceClientId: A, mediaId: ids.picture, screenIds: [ids.screen1], fin: "heure", heureFin: "09:00" })),
    );
    await push("express écran d'un autre client", () =>
      express.lancerDiffusion(idle, form({ espaceClientId: A, mediaId: ids.picture, screenIds: [ids.screenB], fin: "duree", dureeMinutes: "60" })),
    );
    await push("express écran deux fois", () =>
      express.lancerDiffusion(idle, form({ espaceClientId: A, mediaId: ids.picture, screenIds: [ids.screen1, ids.screen1], fin: "duree", dureeMinutes: "60" })),
    );
    await push("express média en suppression", () =>
      express.lancerDiffusion(idle, form({ espaceClientId: A, mediaId: qa.pictureDeleting, screenIds: [ids.screen1], fin: "duree", dureeMinutes: "60" })),
    );
    await push("arrêter express d'un autre client", () => express.annulerDiffusion(idle, form({ espaceClientId: A, id: "nope" })));
    await push("réglages heure invalide", () =>
      settings.enregistrerRestaurant(idle, form({ espaceClientId: A, restaurantId: ids.resto1, nom: "Restaurant 1", fermeture: "25:99" })),
    );
    await push("réglages nom vide", () =>
      settings.enregistrerRestaurant(idle, form({ espaceClientId: A, restaurantId: ids.resto1, nom: "   ", fermeture: "" })),
    );
    await push("réglages restaurant d'un autre client", () =>
      settings.enregistrerRestaurant(idle, form({ espaceClientId: A, restaurantId: ids.restoB, nom: "X", fermeture: "22:00" })),
    );
    await push("publier écran pas prêt", () => editor.publierEcran(idle, form({ espaceClientId: A, screenId: ids.screen2 })));
    await push("publier écran d'un autre client", () => editor.publierEcran(idle, form({ espaceClientId: A, screenId: ids.screenB })));
    await push("ajouter média en suppression", () =>
      editor.ajouterMedia(idle, form({ espaceClientId: A, screenId: ids.screen1, mediaId: qa.pictureDeleting })),
    );
    await push("supprimer média utilisé", () => library.supprimerMedia(idle, form({ espaceClientId: A, mediaId: ids.picture })));
    await push("supprimer média d'un autre client", () => library.supprimerMedia(idle, form({ espaceClientId: A, mediaId: ids.pictureB })));

    for (const [label, result] of results) {
      expect(result, label).not.toHaveProperty("redirected");
      expectEnglishResult(label, result);
      expect(JSON.stringify(result), label).not.toMatch(TECHNICAL);
      for (const secret of [NAMES.campaignB, NAMES.screenB, NAMES.pictureB, NAMES.restoB])
        expect(JSON.stringify(result), label).not.toContain(secret);
    }
    // Reprise C : endroits d'un média sans article, majuscule en tête.
    const inUse = results.find(([l]) => l === "supprimer média utilisé")![1] as { places: string[] };
    expect(inUse.places).toEqual(
      expect.arrayContaining([`Screen “${NAMES.screen1}”`, `Campaign “${NAMES.campaign}”`]),
    );
    expect(inUse.places.some((p) => p.startsWith("Express broadcast of "))).toBe(true);
    expect(inUse.places.join(" ")).not.toMatch(/\bthe\b/i);
    expect((results.find(([l]) => l === "publier écran pas prêt")![1] as { message: string }).message).toBe(
      en["publication.screenNotReady"],
    );
    expect((results.find(([l]) => l === "autre onglet")![1] as { message: string }).message).toBe(en["error.otherTab"]);
  });

  it("commerçant en français : mêmes endroits d'un média qu'avant (articles français gardés)", async () => {
    await becomes("merchant", "fr");
    const library = await import("./(client)/mediatheque/actions");
    const result = (await library.supprimerMedia({ status: "idle" } as never, form({ espaceClientId: f.ids.A, mediaId: ids.picture }))) as {
      places: string[];
    };
    expect(result.places).toEqual(
      expect.arrayContaining([`L'écran « ${NAMES.screen1} »`, `La campagne « ${NAMES.campaign} »`]),
    );
    expect(result.places.some((p) => p.startsWith("La diffusion express du "))).toBe(true);
  });

  it("page de connexion en anglais : mauvais mot de passe, champs vides", async () => {
    const { seConnecter } = await import("./connexion/actions");
    state.headers = new Headers({ "x-forwarded-for": "198.51.100.7" });
    state.cookieLocale = "en";
    for (const [label, values] of [
      ["mauvais mot de passe", { email: "a@example.com", password: "wrong-password" }],
      ["champs vides", { email: "", password: "" }],
    ] as const) {
      const fd = new FormData();
      fd.set("email", values.email);
      fd.set("password", values.password);
      const result = await seConnecter({ error: null, email: "" }, fd);
      expect(result.error, label).toBeTruthy();
      expect(frenchFound(result.error!), label).toEqual([]);
    }
  });
});
