// T06b — tests QA (tour 2) : cas limites autour des correctifs du tour 2.
// Mêmes conditions que admin-t06b.qa.test.tsx : page / action serveur → garde →
// session better-auth → base PGlite, puis worker contre le Xibo simulé. Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés.
//
// Couvre : autres caractères de contrôle (\u0007, \u001f, \u007f, \t, \r, \n)
// dans chaque champ texte des actions admin ; identifiants forgés avec un
// caractère nul ou de contrôle dans TOUTES les actions et pages admin ;
// bandeau « … lancé » (?demande=…) seulement tant que la tâche est active.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { count, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { SCREEN_CHANGED_MEANWHILE } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaigns, clients, jobs, screens, sessions, users } from "@/server/db/schema";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const screenOf: Record<number, string> = {};

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t06b-qa2-"));
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 400 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
});

afterAll(async () => {
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(campaigns);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true });
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
});

afterEach(async () => {
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
  vi.restoreAllMocks();
});

// --- Outils -------------------------------------------------------------------

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}

/** Résultat d'une action : objet renvoyé, « → url » (redirection), « 404 » ou « PAGE D'ERREUR : … » (exception). */
async function outcome<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    return `PAGE D'ERREUR : ${(error as Error).message.split("\n")[0]}`;
  }
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function render(run: () => unknown): Promise<string> {
  const result = await outcome(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const idle = { status: "idle" } as const;
const actions = () => import("@/app/admin/gestion-actions");
const screenPage = async () => (await import("@/app/admin/ecrans/[id]/page")).default;
const clientPage = async () => (await import("@/app/admin/clients/[id]/page")).default;
const withId = (id: string, search: Record<string, string | string[]> = {}) => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(search),
});

const db = () => f.handle.db;
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
const prepareJobs = async (screenId: string) =>
  db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(jobs.createdAt);
const latestJob = async (screenId: string) => (await prepareJobs(screenId)).reverse()[0];

async function runUntilDone(jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const [current] = await db().select().from(jobs).where(eq(jobs.id, jobId));
    if (current!.status === "succeeded" || current!.status === "failed") return current!;
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return (await db().select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
}

async function control(command: Record<string, unknown>) {
  const r = await fetch(`${mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
  expect(r.ok).toBe(true);
}

/** Formulaire tel que la page le rend (état de l'écran au moment de l'affichage). */
async function shownForm(screenId: string, extra: Record<string, string> = {}) {
  const row = await screenRow(screenId);
  const latest = await latestJob(screenId);
  return form({ screenId, attenduClientId: row.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra });
}

async function assignedAndReady(screenId: string, clientId: string, nom: string) {
  const a = await actions();
  expect(await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId, nom })))).toBe(
    `→ /admin/ecrans/${screenId}?demande=attribution`,
  );
  expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("succeeded");
}

/** Caractères de contrôle autres que le caractère nul (testé au tour 1). */
const CONTROLS = [
  ["\\u0007 (bip)", "\u0007"],
  ["\\u001f (séparateur)", "\u001f"],
  ["\\u007f (suppr)", "\u007f"],
  ["retour à la ligne", "\n"],
  ["retour chariot", "\r"],
  ["tabulation", "\t"],
  ["\\u0001", "\u0001"],
] as const;

// --- Caractères de contrôle dans les champs texte ------------------------------------

describe("caractères de contrôle dans les champs texte des actions admin : refus lisible, rien d'écrit", () => {
  it("nom d'écran (écran détecté) : chaque caractère de contrôle au milieu du nom est refusé", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    const results: Record<string, unknown> = {};
    for (const [label, c] of CONTROLS) {
      results[label] = await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: `Vit${c}rine` })));
    }
    const refused = { status: "error", message: "Le nom de l'écran contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau." };
    expect(results).toEqual(Object.fromEntries(CONTROLS.map(([label]) => [label, refused])));
    expect(await prepareJobs(screenId)).toEqual([]);
    const row = await screenRow(screenId);
    expect(row.clientId).toBeNull();
    expect(row.name).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("nom d'écran (« Changer de client ») : caractère de contrôle refusé, l'écran reste au client actuel", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Terrasse");
    const a = await actions();
    for (const [label, c] of CONTROLS) {
      expect(
        await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.B, nom: `Four${c}2` }))),
        label,
      ).toEqual({ status: "error", message: "Le nom de l'écran contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau." });
    }
    const row = await screenRow(screenId);
    expect([row.clientId, row.name]).toEqual([f.ids.A, "Terrasse"]);
    expect(await prepareJobs(screenId)).toHaveLength(1);
  });

  it("nom d'écran : retour à la ligne / tabulation AUTOUR du nom → retirés (comme les espaces), nom propre enregistré", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    expect(
      await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "\n\t Vitrine \r\n" }))),
    ).toBe(`→ /admin/ecrans/${screenId}?demande=attribution`);
    expect((await screenRow(screenId)).name).toBe("Vitrine");
  });

  it("nom d'écran fait uniquement de caractères de contrôle invisibles (\\u0007\\u001f) : refusé, jamais un nom « vide » enregistré", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    expect(await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "\u0007\u001f" })))).toMatchObject({
      status: "error",
    });
    expect(await prepareJobs(screenId)).toEqual([]);
  });

  it("nom et ville d'un nouveau client : chaque caractère de contrôle est refusé avec un message lisible", async () => {
    await as("admin");
    const a = await actions();
    const [before] = await db().select({ n: count() }).from(clients);
    for (const [label, c] of CONTROLS) {
      expect(await outcome(() => a.creerClient(idle, form({ nom: `Bar${c}Tabac`, ville: "" }))), `nom ${label}`).toEqual({
        status: "error",
        message: "Le nom du client contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.",
      });
      expect(await outcome(() => a.creerClient(idle, form({ nom: "Bar", ville: `Ly${c}on` }))), `ville ${label}`).toEqual({
        status: "error",
        message: "La ville contient un caractère invisible non accepté\u00a0: effacez la ville, puis tapez-la à nouveau.",
      });
    }
    // Ville faite seulement d'un caractère nul : refusée (pas « ville vide → null »).
    expect(await outcome(() => a.creerClient(idle, form({ nom: "Bar", ville: "\u0000" })))).toMatchObject({ status: "error" });
    const [after] = await db().select({ n: count() }).from(clients);
    expect(after!.n).toBe(before!.n);
  });

  it("nom et e-mail d'un nouvel utilisateur : chaque caractère de contrôle est refusé, aucun compte créé", async () => {
    await as("admin");
    const a = await actions();
    const [before] = await db().select({ n: count() }).from(users);
    for (const [label, c] of CONTROLS) {
      expect(
        await outcome(() => a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: "sarah@example.com", nom: `Sa${c}rah` }))),
        `nom ${label}`,
      ).toEqual({ status: "error", message: "Le nom contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau." });
      for (const email of [`sa${c}rah@example.com`, `sarah@exa${c}mple.com`, `sarah@example.com${c}x`]) {
        expect(
          await outcome(() => a.creerUtilisateur(idle, form({ clientId: f.ids.A, email, nom: "Sarah" }))),
          `e-mail ${label} ${JSON.stringify(email)}`,
        ).toEqual({ status: "error", message: "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez." });
      }
    }
    const [after] = await db().select({ n: count() }).from(users);
    expect(after!.n).toBe(before!.n);
  });

  it("caractères Unicode « limites » (\\u0085, \\u2028, \\ufeff, émoji, accents) : jamais une page d'erreur", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    for (const c of ["\u0085", " ", "﻿", "🥐", "é"]) {
      const r1 = await outcome(() => a.creerClient(idle, form({ nom: `Bar${c}X`, ville: `V${c}` })));
      expect(String(typeof r1 === "string" ? r1 : (r1 as { status: string }).status), JSON.stringify(c)).toMatch(/^(→ \/admin\/clients\/|error$)/);
      const r2 = await outcome(() => a.creerUtilisateur(idle, form({ clientId: f.ids.A, email: `u${c.codePointAt(0)}@example.com`, nom: `N${c}` })));
      expect(typeof r2 === "object" ? r2.status : r2, JSON.stringify(c)).toMatch(/^(created|error)$/);
    }
    const r3 = await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine " })));
    expect(typeof r3 === "object" ? r3.status : r3).toMatch(/^(→ \/admin\/ecrans\/|error$)/);
    await db().delete(users).where(sql`${users.email} LIKE 'u%@example.com'`);
  });
});

// --- Identifiants forgés --------------------------------------------------------------

const FORGED_IDS = ["a\u0000b", "\u0000", "a\u0007b", "a\nb", "a\u007fb"] as const;

describe("identifiants forgés (caractère nul ou de contrôle) : refus lisible dans TOUTES les actions et pages", () => {
  it("« Retirer du client » : écran forgé → « introuvable » ; champs « attendu… » forgés → « modifié entre-temps »", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Terrasse");
    const a = await actions();
    for (const id of FORGED_IDS) {
      expect(await outcome(() => a.retirerEcran(idle, form({ screenId: id, attenduClientId: f.ids.A, attenduTacheId: "" }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: "Cet écran est introuvable. Rechargez la page.",
      });
      expect(await outcome(async () => a.retirerEcran(idle, await shownForm(screenId, { attenduClientId: id }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: SCREEN_CHANGED_MEANWHILE,
      });
      expect(await outcome(async () => a.retirerEcran(idle, await shownForm(screenId, { attenduTacheId: id }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: SCREEN_CHANGED_MEANWHILE,
      });
    }
    expect((await screenRow(screenId)).clientId).toBe(f.ids.A);
    expect(await prepareJobs(screenId)).toHaveLength(1);
  });

  it("« Réessayer » : écran forgé → « introuvable » ; tâche attendue forgée → « modifié entre-temps », aucune relance", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    await control({ type: "http", path: "/api/playlist", method: "POST", status: 500 });
    await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Caisse" })));
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("failed");
    for (const id of FORGED_IDS) {
      expect(await outcome(() => a.relancerPreparation(idle, form({ screenId: id, attenduClientId: "", attenduTacheId: "" }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: "Cet écran est introuvable. Rechargez la page.",
      });
      expect(await outcome(async () => a.relancerPreparation(idle, await shownForm(screenId, { attenduTacheId: id }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: SCREEN_CHANGED_MEANWHILE,
      });
    }
    expect(await prepareJobs(screenId)).toHaveLength(1);
  });

  it("attribution : écran forgé ou client forgé (caractères de contrôle) → messages « introuvable »", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    for (const id of FORGED_IDS) {
      expect(
        await outcome(() => a.attribuerEcran(idle, form({ screenId: id, clientId: f.ids.A, nom: "V", attenduClientId: "", attenduTacheId: "" }))),
        JSON.stringify(id),
      ).toEqual({ status: "error", message: "Cet écran est introuvable. Rechargez la page." });
      expect(await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: id, nom: "V" }))), JSON.stringify(id)).toEqual({
        status: "error",
        message: "Ce client est introuvable ou désactivé. Rechargez la page.",
      });
    }
    expect(await prepareJobs(screenId)).toEqual([]);
  });

  it("désactiver / réactiver un client forgé → retour à la liste avec « client introuvable »", async () => {
    await as("admin");
    const a = await actions();
    for (const id of FORGED_IDS) {
      expect(await outcome(() => a.desactiverClient(form({ clientId: id }))), JSON.stringify(id)).toBe("→ /admin/clients?erreur=client-introuvable");
      expect(await outcome(() => a.reactiverClient(form({ clientId: id }))), JSON.stringify(id)).toBe("→ /admin/clients?erreur=client-introuvable");
    }
    const [inactive] = await db().select({ n: count() }).from(clients).where(eq(clients.active, false));
    expect(inactive!.n).toBe(0);
  });

  it("désactiver / réactiver un utilisateur forgé → « utilisateur introuvable » ; client forgé + vrai utilisateur → page du vrai client", async () => {
    await as("admin");
    const a = await actions();
    for (const id of FORGED_IDS) {
      expect(await outcome(() => a.desactiverUtilisateur(form({ clientId: f.ids.A, userId: id }))), JSON.stringify(id)).toBe(
        `→ /admin/clients/${f.ids.A}?erreur=utilisateur-introuvable`,
      );
      expect(await outcome(() => a.reactiverUtilisateur(form({ clientId: f.ids.A, userId: id }))), JSON.stringify(id)).toBe(
        `→ /admin/clients/${f.ids.A}?erreur=utilisateur-introuvable`,
      );
    }
    // Identifiant de client forgé dans le formulaire, utilisateur réel : la redirection
    // vise le client réel de l'utilisateur (jamais l'identifiant forgé).
    expect(await outcome(() => a.desactiverUtilisateur(form({ clientId: "a\u0000b", userId: f.ids.userA })))).toBe(
      `→ /admin/clients/${f.ids.A}?utilisateur=desactive`,
    );
    expect(await outcome(() => a.reactiverUtilisateur(form({ clientId: "a\u0000b", userId: f.ids.userA })))).toBe(
      `→ /admin/clients/${f.ids.A}?utilisateur=reactive`,
    );
  });

  it("nouvel utilisateur pour un client forgé (caractère nul ou de contrôle) → refus lisible, aucun compte", async () => {
    await as("admin");
    const a = await actions();
    const [before] = await db().select({ n: count() }).from(users);
    for (const id of FORGED_IDS) {
      expect(
        await outcome(() => a.creerUtilisateur(idle, form({ clientId: id, email: "forge@example.com", nom: "Forgé" }))),
        JSON.stringify(id),
      ).toEqual({ status: "error", message: "Ce client est introuvable ou désactivé. Rechargez la page." });
    }
    const [after] = await db().select({ n: count() }).from(users);
    expect(after!.n).toBe(before!.n);
  });

  it("pages /admin/ecrans/[id] et /admin/clients/[id] avec un identifiant forgé (%00, %07, %0A) → 404, jamais une page d'erreur", async () => {
    await as("admin");
    const screen = await screenPage();
    const client = await clientPage();
    for (const id of FORGED_IDS) {
      expect(await render(() => screen(withId(id) as never)), JSON.stringify(id)).toBe("404");
      expect(await render(() => client(withId(id) as never)), JSON.stringify(id)).toBe("404");
    }
  });
});

// --- Bandeau « … lancé » --------------------------------------------------------------

const BANNER_ATTRIBUTION = "Préparation en cours\u00a0: l'écran est attribué";
const BANNER_RETRAIT = "Retrait en cours\u00a0: l'écran n'est plus attribué";
const BANNER_RELANCE = "Nouvel essai lancé";

describe("bandeau ?demande=… de la page d'un écran : seulement tant que la tâche est active", () => {
  it("attribution : présent tant que la tâche attend / est en cours / a un nouvel essai prévu, absent une fois l'écran prêt", async () => {
    const screenId = screenOf[1]!;
    await as("admin");
    const a = await actions();
    // Xibo lent au premier appel de playlist : résultat incertain → nouvel essai prévu.
    await control({ type: "http", path: "/api/playlist", method: "POST", delayMs: 1500, times: 1, afterHandler: true });
    await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Vitrine" })));
    const page = await screenPage();
    const show = () => render(() => page(withId(screenId, { demande: "attribution" }) as never));

    const pending = await show();
    expect(pending).toContain('data-etat="pending"');
    expect(pending).toContain(BANNER_ATTRIBUTION);

    expect(await runNextJob(deps, JOB_HANDLERS)).toBeTruthy();
    const retrying = await show();
    expect(retrying).toContain('data-etat="retrying"');
    expect(retrying).toContain(BANNER_ATTRIBUTION);

    await new Promise((r) => setTimeout(r, 1600));
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("succeeded");
    const done = await show();
    expect(done).toContain("Écran prêt");
    expect(done).not.toContain(BANNER_ATTRIBUTION);
    // Même chose si on recharge l'adresse avec un autre ?demande= ou un tableau.
    for (const demande of ["retrait", "relance", ["attribution", "attribution"]] as const) {
      const html = await render(() => page(withId(screenId, { demande: demande as string | string[] }) as never));
      expect(html).not.toContain(BANNER_ATTRIBUTION);
      expect(html).not.toContain(BANNER_RETRAIT);
      expect(html).not.toContain(BANNER_RELANCE);
    }
  });

  it("attribution en échec : bandeau absent, « La préparation a échoué » + « Réessayer » ; relance : bandeau présent puis absent", async () => {
    const screenId = screenOf[3]!;
    await as("admin");
    const a = await actions();
    await control({ type: "http", path: "/api/playlist", method: "POST", status: 500 });
    await outcome(async () => a.attribuerEcran(idle, await shownForm(screenId, { clientId: f.ids.A, nom: "Caisse" })));
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("failed");
    const page = await screenPage();
    const failed = await render(() => page(withId(screenId, { demande: "attribution" }) as never));
    expect(failed).toContain("La préparation a échoué");
    expect(failed).toMatch(/<button[^>]*>Réessayer/);
    expect(failed).not.toContain(BANNER_ATTRIBUTION);

    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    expect(await outcome(async () => a.relancerPreparation(idle, await shownForm(screenId)))).toBe(`→ /admin/ecrans/${screenId}?demande=relance`);
    const relaunched = await render(() => page(withId(screenId, { demande: "relance" }) as never));
    expect(relaunched).toContain(BANNER_RELANCE);
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("succeeded");
    const ready = await render(() => page(withId(screenId, { demande: "relance" }) as never));
    expect(ready).toContain("Écran prêt");
    expect(ready).not.toContain(BANNER_RELANCE);
  });

  it("retrait : bandeau présent pendant le nettoyage, absent une fois terminé (succès) et après un échec", async () => {
    const screenId = screenOf[2]!;
    await as("admin");
    await assignedAndReady(screenId, f.ids.A, "Terrasse");
    const a = await actions();
    expect(await outcome(async () => a.retirerEcran(idle, await shownForm(screenId)))).toBe(`→ /admin/ecrans/${screenId}?demande=retrait`);
    const page = await screenPage();
    expect(await render(() => page(withId(screenId, { demande: "retrait" }) as never))).toContain(BANNER_RETRAIT);
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("succeeded");
    expect(await render(() => page(withId(screenId, { demande: "retrait" }) as never))).not.toContain(BANNER_RETRAIT);

    // Nouveau cycle : attribution puis retrait qui échoue (Xibo injoignable).
    await assignedAndReady(screenId, f.ids.B, "Four");
    expect(await outcome(async () => a.retirerEcran(idle, await shownForm(screenId)))).toBe(`→ /admin/ecrans/${screenId}?demande=retrait`);
    await control({ type: "http", path: "/api/*", network: true });
    expect((await runUntilDone((await latestJob(screenId))!.id)).status).toBe("failed");
    const failed = await render(() => page(withId(screenId, { demande: "retrait" }) as never));
    expect(failed).not.toContain(BANNER_RETRAIT);
    expect(failed).toMatch(/<button[^>]*>Réessayer/);
  });

  it("écran jamais préparé (aucune tâche) avec ?demande=attribution dans l'adresse : pas de bandeau", async () => {
    await as("admin");
    const page = await screenPage();
    const html = await render(() => page(withId(screenOf[1]!, { demande: "attribution" }) as never));
    expect(html).toContain("Aucune préparation lancée pour cet écran.");
    expect(html).not.toContain(BANNER_ATTRIBUTION);
  });
});
