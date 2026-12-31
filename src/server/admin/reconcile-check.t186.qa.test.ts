// QA T186 — cas limites du début « Vérification impossible : » d'une raison
// de revérification en échec (page admin « Écarts avec Xibo »).
//
// Voulu (brief T186, français seulement) : le début est reconnu à la casse près
// et quels que soient les blancs avant et après « : » (ou aucun), retiré tant
// qu'il est présent EN TÊTE de la raison ; s'il ne reste rien → message
// générique ; le reste est rendu tel qu'il était écrit. Sans « : » après ces
// mots : affiché comme avant. Anglais : message générique, comme avant.
//
// Deux parties : la fonction pure `reconcileCheckView`, puis la page
// /admin/ecarts rendue côté serveur avec une telle raison en base (même banc
// que src/worker/ecarts-page.t138.qa.test.ts : page → garde → session
// better-auth → PGlite ; seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés). Un gérant n'ouvre jamais cette page.
// Textes attendus écrits en dur (jamais relus dans les dictionnaires).
// Caractères spéciaux écrits en échappement.
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, restaurants, screens, sessions, users } from "@/server/db/schema";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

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
  usePathname: () => "/admin/ecarts",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const NB = "\u00a0";
const NNB = "\u202f";
const ZW = "\u200b";
const HEAD = `V\u00e9rification impossible${NB}: `;
const GENERIC_FR = `V\u00e9rification impossible pour le moment${NB}: r\u00e9essayez dans quelques minutes.`;
const GENERIC_EN = "Check failed: try again in a few minutes.";
const XIBO_FR = `V\u00e9rification impossible${NB}: Xibo n'a pas r\u00e9pondu, r\u00e9essayez dans quelques minutes.`;
const XIBO_EN = "Check failed: Xibo didn't respond, try again in a few minutes.";
const WORDS = "V\u00e9rification impossible";
const REST = "d\u00e9lai d\u00e9pass\u00e9";

// Dimanche 25 octobre 2026, 02:30 à Paris (heure répétée) : la date n'entre pas en jeu.
const AT = new Date("2026-10-25T00:30:00Z");
const NOW = new Date("2026-10-25T01:30:00Z");

function failed(error: string | null) {
  return { id: "tache-qa-t186", status: "failed" as const, payload: {}, error, finishedAt: AT, updatedAt: AT };
}
const fr = (error: string | null) => reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true }).text;
const en = (error: string | null) => reconcileCheckView(failed(error), NOW, "en", { showCampaigns: true }).text;
const count = (text: string, part: string) => text.split(part).length - 1;

/** Blancs voulus par le brief (avant ou après « : »). */
const BLANKS = [" ", NB, NNB, "  ", "\t", "\n", ZW, ""];
const CASES = [WORDS, "v\u00e9rification impossible", "V\u00c9RIFICATION IMPOSSIBLE", "V\u00e9RiFiCaTiOn ImPoSsIbLe"];

/** Générateur pseudo-aléatoire fixe (mêmes cas à chaque lancement). */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

/** Une écriture du début : casse, blanc avant « : », au plus un blanc après (un seul fait partie du début). */
function randomPrefix(rand: () => number): string {
  const words = pick(rand, CASES).replace(" ", pick(rand, [" ", NB, NNB, "  ", "\t", "\n"]));
  const after = pick(rand, [" ", NB, NNB, "\t", "\n", ZW, ""]);
  return `${pick(rand, ["", "", " ", ZW, "\n"])}${words}${pick(rand, BLANKS)}:${after}`;
}

describe("QA T186 — début ailleurs qu'en tête : jamais retiré", () => {
  it("au milieu, après un saut de ligne, à la fin : raison citée telle quelle", () => {
    for (const error of [
      `\u00c9cran 4 : ${WORDS} : ${REST}`,
      `\u00c9cran 4\n${WORDS} : ${REST}`,
      `${REST}. ${WORDS} :`,
      `x${WORDS} : ${REST}`,
      `(${WORDS} : ${REST})`,
      `\u00ab ${WORDS} : ${REST} \u00bb`,
    ]) {
      expect(fr(error), JSON.stringify(error)).toBe(`${HEAD}${error}`);
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("début en tête puis un autre plus loin : seul celui de tête (et ses répétitions collées) est retiré", () => {
    expect(fr(`${WORDS} : ${WORDS} : \u00e9cran 4 ; ${WORDS} : ${REST}`)).toBe(`${HEAD}\u00e9cran 4 ; ${WORDS} : ${REST}`);
  });

  it("début suivi des mêmes mots sans « : » : ces mots restent (règle 3 pour le reste)", () => {
    expect(fr(`${WORDS} : ${WORDS} pour l'\u00e9cran X`)).toBe(`${HEAD}${WORDS} pour l'\u00e9cran X`);
    expect(fr(`${WORDS} : v\u00e9rification impossible`)).toBe(`${HEAD}v\u00e9rification impossible`);
  });

  it("autres signes que « : » (deux-points pleine chasse, point-virgule, tiret) : rien n'est retiré", () => {
    for (const error of [`${WORDS} \uff1a ${REST}`, `${WORDS} ; ${REST}`, `${WORDS} - ${REST}`, `${WORDS}. ${REST}`]) {
      expect(fr(error), JSON.stringify(error)).toBe(`${HEAD}${error}`);
    }
  });

  it("mots voisins (une lettre en moins, sans accent, collés) : rien n'est retiré", () => {
    for (const error of [
      `V\u00e9rification impossibl : ${REST}`,
      `Verification impossible : ${REST}`,
      `V\u00e9rificationimpossible : ${REST}`,
      `Rev\u00e9rification impossible : ${REST}`,
    ]) {
      expect(fr(error), JSON.stringify(error)).toBe(`${HEAD}${error}`);
    }
  });
});

describe("QA T186 — début suivi de « Xibo n'a pas répondu… »", () => {
  it("début (une ou plusieurs fois, toute écriture) + texte Xibo exact : même texte que le message Xibo en français", () => {
    for (const p of [`${WORDS} : `, `v\u00e9rification impossible:`, `${WORDS}${NNB}:\n`, `${WORDS} : ${WORDS}${NB}: `]) {
      expect(fr(`${p}${RECONCILE_XIBO_FAILED}`), JSON.stringify(p)).toBe(XIBO_FR);
      // Anglais : comme avant T186, raison non reconnue comme « Xibo n'a pas répondu » → générique.
      expect(en(`${p}${RECONCILE_XIBO_FAILED}`), JSON.stringify(p)).toBe(GENERIC_EN);
    }
  });

  it("début + « Xibo n'a pas répondu » écrit autrement : reste cité tel qu'écrit, jamais réécrit", () => {
    const rest = "xibo N'A PAS r\u00e9pondu";
    expect(fr(`${WORDS} : ${rest}`)).toBe(`${HEAD}${rest}`);
  });

  it("texte Xibo exact seul (espace ordinaire ou insécable) : message Xibo dans chaque langue (inchangé)", () => {
    for (const error of [RECONCILE_XIBO_FAILED, RECONCILE_XIBO_FAILED.replace(NB, " "), ` ${RECONCILE_XIBO_FAILED}\n`]) {
      expect(fr(error), JSON.stringify(error)).toBe(XIBO_FR);
      expect(en(error), JSON.stringify(error)).toBe(XIBO_EN);
    }
  });
});

describe("QA T186 — raison absente ou vide", () => {
  it("`null`, vide, blancs ordinaires seuls : message « Xibo n'a pas répondu » (inchangé)", () => {
    for (const error of [null, "", " ", " \n\t ", `${NB}${NNB}`]) {
      expect(reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true }), JSON.stringify(error)).toEqual({
        jobId: "tache-qa-t186",
        active: false,
        state: "failed",
        text: XIBO_FR,
      });
      expect(en(error), JSON.stringify(error)).toBe(XIBO_EN);
    }
  });

  it("début entouré de blancs de chaque côté, sans rien d'autre : générique", () => {
    for (const error of [`  ${WORDS} :  `, `\n${ZW}${WORDS}\t:\t${ZW}\n`, `${ZW}${WORDS}:${ZW}${ZW}`]) {
      expect(fr(error), JSON.stringify(error)).toBe(GENERIC_FR);
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });
});

describe("QA T186 — répétitions mélangées, blancs différents (300 cas tirés, toujours les mêmes)", () => {
  it("1 à 6 débuts d'écritures différentes + texte : texte cité une fois, sans aucun début ; anglais générique", () => {
    const rand = prng(186);
    for (let i = 0; i < 300; i++) {
      const n = 1 + Math.floor(rand() * 6);
      const prefix = Array.from({ length: n }, () => randomPrefix(rand)).join("");
      const error = `${prefix}${REST}`;
      expect(fr(error), JSON.stringify(error)).toBe(`${HEAD}${REST}`);
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("1 à 6 débuts d'écritures différentes, rien après (ou des blancs) : générique", () => {
    const rand = prng(2026);
    for (let i = 0; i < 300; i++) {
      const n = 1 + Math.floor(rand() * 6);
      const prefix = Array.from({ length: n }, () => randomPrefix(rand)).join("");
      const error = `${prefix}${pick(rand, ["", " ", ZW, `${ZW}\n${NB}`, "\t\t"])}`;
      expect(fr(error), JSON.stringify(error)).toBe(GENERIC_FR);
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("anglais, chaque forme (casse × blanc avant × blanc après), seule ou répétée : jamais de texte français", () => {
    for (const words of CASES) {
      for (const before of BLANKS) {
        for (const after of [" ", NB, NNB, "\t", "\n", ZW, ""]) {
          const p = `${words}${before}:${after}`;
          for (const error of [p, `${p}${p}`, `${p}${REST}`, `${p}${p}${p}${REST}`]) {
            const text = en(error);
            expect(text, JSON.stringify(error)).toBe(GENERIC_EN);
            expect(text).not.toMatch(/v\u00e9rification|d\u00e9lai/i);
          }
        }
      }
    }
  });

  it("le même appel répété donne le même texte (aucun état gardé d'un appel à l'autre)", () => {
    const inputs = [`${WORDS} : ${REST}`, `${WORDS}:${WORDS}:${REST}`, `${WORDS} :`, `\u00c9cran : ${REST}`];
    const first = inputs.map(fr);
    for (let round = 0; round < 5; round++) {
      expect(inputs.map(fr)).toEqual(first);
      expect([...inputs].reverse().map(fr)).toEqual([...first].reverse());
    }
    expect(first).toEqual([`${HEAD}${REST}`, `${HEAD}${REST}`, GENERIC_FR, `${HEAD}\u00c9cran : ${REST}`]);
  });
});

describe("QA T186 — raisons très longues", () => {
  // Bornes larges : machine partagée et chargée ; on cherche un emballement, pas une mesure fine.
  const LIMIT_MS = 3_000;

  it("texte de 200 000 caractères après trois débuts : cité en entier, tel qu'écrit", () => {
    const long = `${REST} ${"x\u00e9".repeat(100_000)}`;
    const started = performance.now();
    const text = fr(`${WORDS} : ${WORDS}${NB}:\n${WORDS}:${long}`);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    expect(text).toBe(`${HEAD}${long}`);
  });

  it("5 000 débuts répétés puis un texte, ou rien : texte une fois / générique", () => {
    const many = `${WORDS} : `.repeat(5_000);
    const started = performance.now();
    expect(fr(`${many}${REST}`)).toBe(`${HEAD}${REST}`);
    expect(fr(many)).toBe(GENERIC_FR);
    expect(en(`${many}${REST}`)).toBe(GENERIC_EN);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  });

  it("100 000 blancs à chaque endroit du début (motif piège) : réponse rapide, résultat voulu", () => {
    const blanks = `${ZW} ${NB}`.repeat(33_334);
    const started = performance.now();
    // Après « : » : un blanc fait partie du début, les autres restent dans la raison.
    expect(fr(`${WORDS} :${blanks}X`)).toBe(`${HEAD}${blanks.slice(1)}X`);
    expect(fr(`${WORDS} :${blanks}`)).toBe(GENERIC_FR);
    // Avant « : » et entre les mots : reconnus.
    expect(fr(`V\u00e9rification${blanks}impossible${blanks}:X`)).toBe(`${HEAD}X`);
    // Sans « : » à la fin : rien n'est retiré, raison citée telle quelle.
    const noColon = `${WORDS}${blanks}X`;
    expect(fr(noColon)).toBe(`${HEAD}${noColon}`);
    const noSecondWord = `V\u00e9rification${blanks}impossibl`;
    expect(fr(noSecondWord)).toBe(`${HEAD}${noSecondWord}`);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  });
});

describe("QA T186 — forme du code (critères 1 et 4)", () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

  it("le cas `failed` passe par `failedText(raison, langue)`, sans ternaire imbriqué", () => {
    const source = read("src/server/admin/reconcile-check.ts");
    expect(source).toMatch(/function failedText\(reason: string \| undefined, locale: Locale\): string/);
    const failedCase = source.slice(source.indexOf('case "failed"'), source.indexOf('case "succeeded"'));
    expect(failedCase).toContain("failedText(");
    expect(failedCase).not.toMatch(/\?[^;]*\?/);
  });

  it("`withoutTextPrefix` est toujours exporté par src/i18n/spaces.ts", () => {
    expect(read("src/i18n/spaces.ts")).toMatch(/export function withoutTextPrefix\(/);
  });
});

// ---------------------------------------------------------------------------
// Page /admin/ecarts rendue avec une telle raison en base.

let f: AuthFixture;
let screenId = "";

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f?.close();
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ active: true, locale: "fr" });
  const existing = await db.select({ id: screens.id }).from(screens).orderBy(screens.xiboDisplayId);
  if (existing.length > 0) {
    screenId = existing[0]!.id;
  } else {
    const [row] = await db.insert(screens).values({ xiboDisplayId: 9386, name: "QA 186" }).returning({ id: screens.id });
    screenId = row!.id;
  }
});

const db = () => f.handle.db;

async function renderRaw(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  try {
    return renderToStaticMarkup((await page()) as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `\u2192 ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

/** Écran du client A avec un écart ouvert et une revérification en échec dont la raison est `error`. */
async function seed(error: string | null) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, f.ids.A)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId: f.ids.A, restaurantId: r!.id, name: "Vitrine" }).where(eq(screens.id, screenId));
  await db().insert(alerts).values({
    clientId: f.ids.A,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qa-t186`,
    details: { screenId, kind: "orphan_event", key: "qa-t186", scope: "events" },
    message: "Detail technique neutre",
    createdAt: new Date(Date.now() - 120_000),
  });
  await db().insert(jobs).values({
    type: "reconcile",
    clientId: f.ids.A,
    status: "failed",
    createdByRole: "admin",
    payload: { screenId },
    error,
    finishedAt: new Date(Date.now() - 30_000),
  });
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Texte des bandeaux « résultat de la vérification » de la page. */
function results(html: string): string[] {
  return [...html.matchAll(/<p[^>]*data-testid="resultat-verification"[^>]*>([\s\S]*?)<\/p>/g)].map((m) =>
    decode(m[1]!.replace(/<[^>]*>/g, "")),
  );
}

describe("QA T186 — page « Écarts avec Xibo » avec une raison au début répété en base", () => {
  it("français : début répété (écritures mélangées) retiré, raison citée une fois, « Vérification impossible » une seule fois", async () => {
    await seed(`v\u00e9rification impossible${NNB}:\n${WORDS}:${ZW}V\u00c9RIFICATION  IMPOSSIBLE\t: ${REST} <b>`);
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(results(html)).toEqual([`${HEAD}${REST} <b>`]);
    expect(html).toContain('data-etat="failed"');
    expect(count(html.toLowerCase(), "v\u00e9rification impossible")).toBe(1);
    // Le reste est échappé, jamais injecté comme balise.
    expect(html).not.toContain(`${REST} <b>`);
  });

  it("français : début répété seul → message générique ; début + texte Xibo → message Xibo", async () => {
    await seed(`${WORDS} : ${WORDS}${NB}:${ZW}`);
    state.headers = await f.login("admin");
    expect(results(await renderRaw())).toEqual([GENERIC_FR]);

    await db().delete(jobs);
    await db().delete(alerts);
    await seed(`${WORDS}:${RECONCILE_XIBO_FAILED}`);
    expect(results(await renderRaw())).toEqual([XIBO_FR]);
  });

  it("français : « Vérification impossible pour l'écran X » en base : citée telle quelle (inchangé)", async () => {
    await seed(`${WORDS} pour l'\u00e9cran X`);
    state.headers = await f.login("admin");
    expect(results(await renderRaw())).toEqual([`${HEAD}${WORDS} pour l'\u00e9cran X`]);
  });

  it("raison `null` en base : « Xibo n'a pas répondu » (inchangé)", async () => {
    await seed(null);
    state.headers = await f.login("admin");
    expect(results(await renderRaw())).toEqual([XIBO_FR]);
  });

  it("anglais : message générique, aucun texte français de la raison", async () => {
    await seed(`${WORDS} : ${WORDS} : ${REST}`);
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    state.headers = await f.login("admin");
    const html = await renderRaw();
    expect(results(html)).toEqual([GENERIC_EN]);
    expect(html).not.toContain("V\u00e9rification");
    expect(html).not.toContain(REST);
  });

  it.each(["a", "b"] as const)("gérant %s : la page reste fermée (ni nom d'écran, ni résultat, ni raison)", async (who) => {
    await seed(`${WORDS} : ${WORDS} : ${REST}`);
    state.headers = await f.login(who);
    const html = await renderRaw();
    expect(html).not.toContain("Vitrine");
    expect(results(html)).toEqual([]);
    expect(html).not.toContain(REST);
    expect(html).not.toContain("r\u00e9essayez dans quelques minutes");
  });

  it("sans session : la page reste fermée", async () => {
    await seed(`${WORDS} : ${REST}`);
    const html = await renderRaw();
    expect(html).not.toContain("Vitrine");
    expect(results(html)).toEqual([]);
    expect(html).not.toContain(REST);
  });
});
