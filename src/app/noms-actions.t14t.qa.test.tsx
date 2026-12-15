// QA T14t (critères 2 à 4) par les VRAIES actions serveur et pages : chaque
// caractère interdit (contrôles C0/C1, DEL) saisi dans un formulaire →
// message clair dans la langue de la personne, jamais une erreur interne de
// la base, rien d'écrit. Parcours : gérant (réglages du restaurant,
// campagne), admin dans l'espace d'un client, équipe Tevee (créer un client,
// un gérant, un restaurant, renommer un restaurant, attribuer un écran),
// connexion avec un e-mail piégé (message générique, aucune session, aucune
// fuite), journal admin (détails coupés par graphèmes, filtre piégé).
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés ;
// aucun appel au serveur des écrans (les actions écrivent en base).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, notInArray } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  auditLog,
  campaigns,
  clients,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Caractères qu'un formulaire peut réellement transporter (une moitié d'emoji isolée devient U+FFFD dans un FormData). */
const INTERDITS: [string, string][] = [
  ["U+0000", "\u0000"],
  ["U+0009", "\u0009"],
  ["U+000A", "\u000a"],
  ["U+001F", "\u001f"],
  ["U+007F", "\u007f"],
  ["U+0080", "\u0080"],
  ["U+009F", "\u009f"],
];
const TECHNIQUE = /postgres|sql|u0000|0x00|byte|unicode|surrogate|drizzle|stack|error:/i;

let f: AuthFixture;
let storageDir: string;
let ip = 0;
const ids = { restoA: "", restoB: "", libre: "" };
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14t-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(users).where(notInArray(users.id, [f.ids.admin, f.ids.userA, f.ids.userB]));
  await db.delete(restaurants);
  await db.delete(clients).where(notInArray(clients.id, [f.ids.A, f.ids.B]));
  await db.update(users).set({ locale: "fr", limitedToRestaurants: false, active: true });
  await db.update(clients).set({ active: true });
  ids.restoA = (await db.insert(restaurants).values({ clientId: f.ids.A, name: "Le Comptoir" }).returning())[0]!.id;
  ids.restoB = (await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" }).returning())[0]!.id;
  ids.libre = (await db.insert(screens).values({ clientId: null, name: "Nouvel écran", xiboDisplayId: 901 }).returning())[0]!.id;
});

async function as(who: "admin" | "a" | "b", locale: "fr" | "en" = "fr") {
  const id = who === "admin" ? f.ids.admin : who === "a" ? f.ids.userA : f.ids.userB;
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, id));
  ip += 1;
  state.headers = await f.login(who, `198.51.100.${ip % 250}`);
}

function form(values: Record<string, string | string[]>, espace: string | null = f.ids.A): FormData {
  const fd = new FormData();
  if (espace) fd.set("espaceClientId", espace);
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

/** Tables métier + audit : rien ne doit changer après un refus. */
async function snapshot(): Promise<string> {
  const { db } = f.handle;
  return JSON.stringify(
    await Promise.all([
      db.select().from(clients),
      db.select().from(users),
      db.select().from(restaurants),
      db.select().from(screens),
      db.select().from(campaigns),
      db.select().from(jobs),
      db.select().from(auditLog),
    ]),
  );
}

/** Résultat d'une action : l'état rendu, ou la redirection. Jamais une exception d'une autre sorte. */
async function run(action: () => Promise<unknown>): Promise<unknown> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Redirected) return { redirect: error.url };
    throw error;
  }
}

function refusClair(r: unknown, attendu: RegExp): void {
  expect(r).toMatchObject({ status: "error" });
  // Seulement ce qui est affiché comme message (la saisie renvoyée dans `values` est la saisie elle-même).
  const { message, errors } = r as { message?: unknown; errors?: unknown };
  const texte = JSON.stringify({ message, errors });
  expect(texte).toMatch(attendu);
  expect(texte).not.toMatch(TECHNIQUE);
}

describe("QA T14t — gérant : réglages du restaurant", () => {
  it.each(INTERDITS)("nom avec %s : message clair (FR), rien d'écrit", async (_n, c) => {
    await as("a");
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const avant = await snapshot();
    const r = await run(() => enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom: `Le${c}Comptoir`, fermeture: "" })));
    refusClair(r, /nom du restaurant contient un caractère invisible non accepté/);
    expect(await snapshot()).toBe(avant);
  });

  it("en anglais : message clair en anglais", async () => {
    await as("a", "en");
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const r = await run(() => enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom: "Le\u0000Comptoir", fermeture: "" })));
    refusClair(r, /restaurant name contains a hidden character that isn't allowed/);
  });

  it("emoji composé, drapeau, insécables : enregistré tel quel", async () => {
    await as("a");
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const nom = "Chez Zoé ! 👩🏽‍🍳 🇫🇷";
    const r = await run(() => enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom, fermeture: "" })));
    expect(r).toMatchObject({ status: "ok" });
    const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, ids.restoA));
    expect(row!.name).toBe(nom);
    const [ligne] = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "restaurant.rename"));
    expect(JSON.stringify(ligne!.details)).toContain("👩🏽‍🍳");
  });

  it("moitié d'emoji isolée envoyée par un formulaire : arrive en U+FFFD (comme un vrai navigateur), jamais une erreur de la base", async () => {
    await as("a");
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const r = await run(() => enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom: "Pizza\ud83d", fermeture: "" })));
    expect(["ok", "error"]).toContain((r as { status: string }).status);
    const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, ids.restoA));
    expect(row!.name.isWellFormed()).toBe(true);
  });

  it.each(INTERDITS)("B renomme le restaurant de A avec %s : refusé, même réponse que sur un identifiant inexistant, A intact", async (_n, c) => {
    await as("b");
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const avant = await snapshot();
    const surA = await run(() =>
      enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom: `X${c}Y`, fermeture: "" }, f.ids.B)),
    );
    const surRien = await run(() =>
      enregistrerRestaurant(
        { status: "idle" } as never,
        form({ restaurantId: "00000000-0000-4000-8000-000000000000", nom: `X${c}Y`, fermeture: "" }, f.ids.B),
      ),
    );
    expect(surA).toMatchObject({ status: "error" });
    expect(surA).toEqual(surRien);
    expect(JSON.stringify(surA)).not.toContain("Comptoir");
    expect(await snapshot()).toBe(avant);
  });
});

describe("QA T14t — campagne (gérant, admin dans l'espace)", () => {
  const champs = (name: string) =>
    form({
      name,
      mediaIds: ["00000000-0000-4000-8000-000000000001"],
      screenIds: ["00000000-0000-4000-8000-000000000002"],
      frequency: "daily",
      allDay: "1",
      startDate: "2037-02-01",
      endDate: "",
      mode: "replace",
    });
  const idle = { status: "idle", message: null, errors: {} } as never;

  it.each(INTERDITS)("gérant, nom avec %s : message sous le champ « nom », rien d'écrit", async (_n, c) => {
    await as("a");
    const { enregistrerCampagne } = await import("@/app/(client)/campagnes/actions");
    const avant = await snapshot();
    const r = (await run(() => enregistrerCampagne(idle, champs(`Happy${c}hour`)))) as { errors?: { name?: string } };
    refusClair(r, /caractère invisible non accepté/);
    expect(r.errors?.name).toMatch(/caractère invisible non accepté/);
    expect(await snapshot()).toBe(avant);
  });

  it("admin (en anglais) dans l'espace de A : nom avec U+0000 → message en anglais, rien d'écrit", async () => {
    await as("admin", "en");
    const { ouvrirEspace } = await import("@/app/admin/actions");
    await expect(ouvrirEspace(form({ clientId: f.ids.A }, null))).rejects.toMatchObject({ url: "/ecrans" });
    const { enregistrerCampagne } = await import("@/app/(client)/campagnes/actions");
    const avant = await snapshot();
    const r = (await run(() => enregistrerCampagne(idle, champs("Happy\u0000hour")))) as { errors?: { name?: string } };
    refusClair(r, /hidden character that isn't allowed/);
    expect(await snapshot()).toBe(avant);
    // Réglages du restaurant de A, toujours dans l'espace : même refus propre.
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const r2 = await run(() => enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoA, nom: "A\u0085B", fermeture: "" })));
    refusClair(r2, /hidden character that isn't allowed/);
    expect(await snapshot()).toBe(avant);
  });
});

describe("QA T14t — équipe Tevee : clients, gérants, restaurants, écrans", () => {
  it.each(INTERDITS)("%s dans le nom ou la ville d'un nouveau client : message clair, aucun client créé", async (_n, c) => {
    await as("admin");
    const { creerClient } = await import("@/app/admin/gestion-actions");
    const avant = await snapshot();
    refusClair(await run(() => creerClient({ status: "idle" } as never, form({ nom: `Bis${c}trot`, ville: "Lyon" }, null))), /nom du client contient un caractère invisible non accepté/);
    refusClair(await run(() => creerClient({ status: "idle" } as never, form({ nom: "Bistrot", ville: `Ly${c}on` }, null))), /ville contient un caractère invisible non accepté/);
    expect(await snapshot()).toBe(avant);
  });

  it("client au nom avec emoji composé, drapeau et insécable : créé tel quel, son restaurant par défaut aussi", async () => {
    await as("admin");
    const { creerClient } = await import("@/app/admin/gestion-actions");
    const nom = "Chez Zoé 👩🏽‍🍳 🇫🇷";
    const r = (await run(() => creerClient({ status: "idle" } as never, form({ nom, ville: "Lille" }, null)))) as { redirect?: string };
    expect(r.redirect).toMatch(/^\/admin\/clients\/.+\?client=cree$/);
    const [client] = await f.handle.db.select().from(clients).where(eq(clients.name, nom));
    expect(client).toBeDefined();
    const [resto] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, client!.id));
    expect(resto!.name).toBe(nom);
  });

  it.each(INTERDITS)("%s dans le nom ou l'e-mail d'un nouveau gérant : message clair, aucun compte, aucun mot de passe rendu", async (_n, c) => {
    await as("admin");
    const { creerUtilisateur } = await import("@/app/admin/gestion-actions");
    const avant = await snapshot();
    const r1 = await run(() =>
      creerUtilisateur({ status: "idle" } as never, form({ clientId: f.ids.A, email: "qa.t14t@example.com", nom: `Chl${c}oé` }, null)),
    );
    refusClair(r1, /nom contient un caractère invisible non accepté/);
    const r2 = await run(() =>
      creerUtilisateur({ status: "idle" } as never, form({ clientId: f.ids.A, email: `qa${c}t14t@example.com`, nom: "Chloé" }, null)),
    );
    refusClair(r2, /adresse e-mail n'est pas valide/);
    for (const r of [r1, r2]) expect(JSON.stringify(r)).not.toMatch(/initialPassword/);
    expect(await snapshot()).toBe(avant);
  });

  it.each(INTERDITS)("%s dans le nom d'un restaurant (ajout, modification) : message clair, rien d'écrit", async (_n, c) => {
    await as("admin");
    const { creerRestaurant, modifierRestaurant } = await import("@/app/admin/gestion-actions");
    const avant = await snapshot();
    refusClair(
      await run(() => creerRestaurant({ status: "idle" } as never, form({ clientId: f.ids.A, nom: `An${c}nexe` }, null))),
      /caractère invisible non accepté/,
    );
    refusClair(
      await run(() => modifierRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoB, nom: `Bou${c}lange`, fermeture: "" }, null))),
      /caractère invisible non accepté/,
    );
    expect(await snapshot()).toBe(avant);
  });

  it.each(INTERDITS)("%s dans le nom d'un écran à attribuer : message clair, aucune tâche, écran libre", async (_n, c) => {
    await as("admin");
    const { attribuerEcran } = await import("@/app/admin/gestion-actions");
    const avant = await snapshot();
    const r = await run(() =>
      attribuerEcran({ status: "idle" } as never, form({ screenId: ids.libre, clientId: f.ids.A, nom: `Vi${c}trine`, expectedClientId: "", expectedJobId: "" }, null)),
    );
    refusClair(r, /nom de l'écran contient un caractère invisible non accepté/);
    expect(await snapshot()).toBe(avant);
  });

  it("un gérant n'utilise aucune de ces actions (même avec un nom piégé) : rien d'écrit", async () => {
    await as("a");
    const x = await import("@/app/admin/gestion-actions");
    const avant = await snapshot();
    for (const action of [
      () => x.creerClient({ status: "idle" } as never, form({ nom: "Pirate\u0000", ville: "" }, null)),
      () => x.creerRestaurant({ status: "idle" } as never, form({ clientId: f.ids.A, nom: "Pirate\u0000" }, null)),
      () => x.modifierRestaurant({ status: "idle" } as never, form({ restaurantId: ids.restoB, nom: "Pirate\u0000", fermeture: "" }, null)),
    ]) {
      const outcome = await action().then(
        (r) => r,
        (e: unknown) => e,
      );
      expect(outcome instanceof Redirected || outcome instanceof NotFound || (outcome as { status?: string }).status === "error").toBe(true);
    }
    expect(await snapshot()).toBe(avant);
  });
});

describe("QA T14t — connexion avec un e-mail piégé", () => {
  it.each([...INTERDITS, ["moitié haute (U+D83D)", "\ud83d"], ["moitié basse (U+DC4D)", "\udc4d"]])(
    "%s dans l'e-mail (bon mot de passe) : même message générique qu'un mauvais mot de passe, aucune session, aucune ligne d'audit",
    async (_n, c) => {
      const { seConnecter } = await import("@/app/connexion/actions");
      state.headers = new Headers({ "x-forwarded-for": "192.0.2.77" });
      const fd = new FormData();
      fd.set("email", `${EMAILS.a.slice(0, 3)}${c}${EMAILS.a.slice(3)}`);
      fd.set("password", PASSWORDS.a);
      const r = (await run(() => seConnecter({ error: null, email: "" }, fd))) as { error?: string };
      // Message générique, identique à celui d'un mauvais mot de passe (même clé de traduction).
      expect(r.error).toBe(translate("fr", "error.login.invalid"));
      expect(r.error).not.toMatch(TECHNIQUE);
      expect(await f.handle.db.select().from(sessions)).toEqual([]);
      expect(await f.handle.db.select().from(auditLog)).toEqual([]);
    },
  );

  it("e-mail piégé envoyé 50 fois : jamais « trop de tentatives » pour le vrai compte (le limiteur n'est pas touché)", async () => {
    const { seConnecter } = await import("@/app/connexion/actions");
    state.headers = new Headers({ "x-forwarded-for": "192.0.2.78" });
    for (let i = 0; i < 50; i++) {
      const fd = new FormData();
      fd.set("email", `${EMAILS.b}\u0000`);
      fd.set("password", "x");
      await run(() => seConnecter({ error: null, email: "" }, fd));
    }
    const ok = new FormData();
    ok.set("email", EMAILS.b);
    ok.set("password", PASSWORDS.b);
    expect(await run(() => seConnecter({ error: null, email: "" }, ok))).toMatchObject({ redirect: expect.any(String) });
  });
});

describe("QA T14t — journal de l'équipe Tevee", () => {
  const decode = (s: string) =>
    s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

  async function render(load: () => unknown): Promise<string> {
    try {
      return decode(renderToStaticMarkup((await load()) as ReactElement));
    } catch (error) {
      if (error instanceof Redirected) return `→ ${error.url}`;
      if (error instanceof NotFound) return "404";
      throw error;
    }
  }

  it("détails longs pleins d'emojis composés, à chaque décalage : page bien formée, aucun emoji coupé", async () => {
    const { db } = f.handle;
    const emoji = "👨‍👩‍👧";
    for (let decalage = 0; decalage < emoji.length; decalage++) {
      await db.insert(auditLog).values({
        actorUserId: f.ids.admin,
        clientId: f.ids.A,
        action: `qa.t14t.${decalage}`,
        targetType: "client",
        details: { nom: `${"x".repeat(decalage)}${emoji.repeat(60)}` },
      });
    }
    await as("admin");
    const html = await render(async () =>
      (await import("@/app/admin/journal/page")).default({ searchParams: Promise.resolve({}) } as never),
    );
    expect(html).toContain("qa.t14t.0");
    expect(html.isWellFormed()).toBe(true);
    // Chaque coupe tombe entre deux familles entières : aucune famille amputée.
    const morceaux = html.match(/\{"nom":"x*(?:👨‍👩‍👧)*[^"<]*/g) ?? [];
    expect(morceaux.length).toBeGreaterThan(0);
    for (const m of morceaux) {
      const reste = m.replace(/^\{"nom":"x*/, "").replaceAll(emoji, "");
      expect(reste === "" || reste === "…", `reste « ${reste} »`).toBe(true);
    }
  });

  it.each([
    ["caractère nul", { action: "client.create\u0000" }],
    ["contrôle C1", { action: "a\u0085" }],
    ["moitié d'emoji isolée", { action: "client\ud800" }],
    ["client piégé", { client: "\u0000" }],
  ])("filtre de l'adresse avec %s : page affichée, pas d'erreur interne", async (_n, sp) => {
    await as("admin");
    const html = await render(async () =>
      (await import("@/app/admin/journal/page")).default({ searchParams: Promise.resolve(sp) } as never),
    );
    expect(html).not.toBe("404");
    expect(html).not.toMatch(/^→/);
    expect(html.length).toBeGreaterThan(100);
  });
});
