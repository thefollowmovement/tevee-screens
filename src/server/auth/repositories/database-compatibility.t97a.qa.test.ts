// T97a (QA) : lectures de compatibilité de /admin qui se croisent. Toutes les
// façons d'entrelacer 3 lectures (départs et fins mélangés, réussites et
// échecs), 4 lectures parties ensemble, et des délais dépassés. Promesses
// contrôlées à la main : aucune attente réelle.
//
// Règle attendue (brief T97a et docs/decisions.md « T96a », « T97a ») :
// - une lecture en échec commencée avant une lecture réussie déjà finie
//   n'écrit rien et n'ouvre pas de panne ;
// - sinon : une ligne au premier échec d'une panne, plus rien tant que ça
//   échoue ; une lecture réussie clôt la panne ;
// - la ligne ne contient jamais le message d'origine, ni l'adresse de la base.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessContext } from "@/server/auth";
import type { Database } from "@/server/db";
import { DATABASE_ATTEMPT_MS } from "@/server/db/migration-state";
import { databaseCompatibilityRepository } from "./database-compatibility";

const ADMIN: AccessContext = { userId: "admin-qa", role: "admin", clientId: null };
const FAUSSE_ADRESSE = "postgres://gerant-qa:MotDePasse-Factice-97@localhost:5432/base_qa";
const REPONSE = [{ version: "170000", encoding: "LATIN1", ctype: "C.UTF-8", provider: "c" }];
const PROBLEMES = [{ kind: "encoding", encoding: "LATIN1" }];
const LIGNE = /^Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: [^\n]+$/;

const ERREURS = [
  () => Object.assign(new Error(`connect ECONNREFUSED ${FAUSSE_ADRESSE}`), { code: "ECONNREFUSED" }),
  () => Object.assign(new Error(`password authentication failed for MotDePasse-Factice-97 (${FAUSSE_ADRESSE})`), { code: "28P01" }),
  () => new Error(`boum ${FAUSSE_ADRESSE}`),
  () => `chaîne levée ${FAUSSE_ADRESSE}`,
];

type Lecture = { reussir: () => void; echouer: (n?: number) => void };

function fausseBase() {
  const lectures: Lecture[] = [];
  const db = {
    execute: vi.fn(
      () =>
        new Promise((ok, ko) => {
          lectures.push({ reussir: () => ok(REPONSE), echouer: (n = 0) => ko(ERREURS[n % ERREURS.length]!()) });
        }),
    ),
  } as unknown as Database;
  return { db, lectures };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let warn: ReturnType<typeof vi.spyOn>;
let ancienneAdresse: string | undefined;
const lignes = () => warn.mock.calls.map((c: unknown[]) => c.map(String).join(" "));

beforeEach(() => {
  ancienneAdresse = process.env.DATABASE_URL;
  process.env.DATABASE_URL = FAUSSE_ADRESSE;
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
  if (ancienneAdresse === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ancienneAdresse;
});

function verifierLigne(ligne: string) {
  expect(ligne).toMatch(LIGNE);
  expect(ligne).not.toMatch(/MotDePasse|Factice|gerant-qa|base_qa|5432|postgres:\/\/|ECONNREFUSED [^)]|authentication|boum|chaîne levée/);
}

type Evenement = { type: "depart"; lecture: number } | { type: "fin"; lecture: number; reussit: boolean };

/** Toutes les suites de départs et de fins où chaque lecture part avant de finir. */
function entrelacements(n: number): number[][] {
  const resultats: number[][] = [];
  const parcourir = (suite: number[], partis: Set<number>, finis: Set<number>) => {
    if (finis.size === n) return resultats.push([...suite]);
    for (let i = 0; i < n; i++) {
      if (!partis.has(i) && (i === 0 || partis.has(i - 1))) {
        // Départs dans l'ordre des numéros (le numéro EST l'ordre de départ).
        partis.add(i);
        parcourir([...suite, i], partis, finis);
        partis.delete(i);
      } else if (partis.has(i) && !finis.has(i)) {
        finis.add(i);
        parcourir([...suite, n + i], partis, finis);
        finis.delete(i);
      }
    }
  };
  parcourir([], new Set(), new Set());
  return resultats;
}

/**
 * Lignes attendues, écrites à partir de l'historique (pas d'état) : un échec
 * écrit si aucune réussite PARTIE APRÈS LUI n'est déjà finie, et si aucun
 * échec n'a déjà écrit depuis la dernière réussite finie.
 */
function lignesAttendues(evenements: Evenement[]): number {
  let total = 0;
  const vus: Evenement[] = [];
  for (const e of evenements) {
    if (e.type === "fin" && !e.reussit) {
      const reussitesFinies = vus.filter((v): v is Extract<Evenement, { type: "fin" }> => v.type === "fin" && v.reussit);
      const doublee = reussitesFinies.some((r) => r.lecture > e.lecture);
      const derniere = vus.findLastIndex((v) => v.type === "fin" && v.reussit);
      const dejaEcrit = vus.slice(derniere + 1).some((v) => v.type === "fin" && !v.reussit && (v as { ecrit?: boolean }).ecrit);
      if (!doublee && !dejaEcrit) {
        total++;
        vus.push({ ...e, ecrit: true } as Evenement);
        continue;
      }
    }
    vus.push(e);
  }
  return total;
}

async function jouer(n: number, suite: number[], issues: boolean[]) {
  const { db, lectures } = fausseBase();
  const repo = databaseCompatibilityRepository(db, 60_000);
  const promesses: Promise<unknown>[] = [];
  const evenements: Evenement[] = [];
  for (const pas of suite) {
    if (pas < n) {
      promesses[pas] = repo.problems(ADMIN);
      evenements.push({ type: "depart", lecture: pas });
    } else {
      const i = pas - n;
      if (issues[i]) lectures[i]!.reussir();
      else lectures[i]!.echouer(i);
      evenements.push({ type: "fin", lecture: i, reussit: issues[i]! });
    }
    await flush();
    expect(lectures.length).toBe(evenements.filter((e) => e.type === "depart").length);
  }
  const resultats = await Promise.all(promesses);
  resultats.forEach((r, i) => expect(r).toEqual(issues[i] ? PROBLEMES : []));
  return { evenements, attendues: lignesAttendues(evenements) };
}

function issuesPossibles(n: number): boolean[][] {
  return Array.from({ length: 2 ** n }, (_, m) => Array.from({ length: n }, (_, i) => Boolean(m & (1 << i))));
}

describe("3 lectures, tous les entrelacements de départs et de fins", () => {
  const suites = entrelacements(3);

  // 6!/2^3 = 90 suites, divisées par 3! car le numéro d'une lecture est son
  // rang de départ : 15 entrelacements distincts.
  it("il y a bien 15 entrelacements", () => {
    expect(suites).toHaveLength(15);
  });

  it.each(issuesPossibles(3).map((issues) => [issues.map((r) => (r ? "réussite" : "échec")).join(", "), issues] as const))(
    "%s : nombre de lignes conforme à la règle, jamais de secret",
    async (_, issues) => {
      for (const suite of suites) {
        warn.mockClear();
        const { evenements, attendues } = await jouer(3, suite, issues);
        expect(lignes(), JSON.stringify(evenements)).toHaveLength(attendues);
        lignes().forEach(verifierLigne);
      }
    },
  );
});

describe("4 lectures parties ensemble, finies dans tous les ordres", () => {
  const ordres: number[][] = [];
  const permuter = (reste: number[], suite: number[]) => {
    if (reste.length === 0) ordres.push(suite);
    reste.forEach((x, k) => permuter([...reste.slice(0, k), ...reste.slice(k + 1)], [...suite, x]));
  };
  permuter([0, 1, 2, 3], []);

  it.each(issuesPossibles(4).map((issues) => [issues.map((r) => (r ? "ok" : "ko")).join(" "), issues] as const))(
    "%s : nombre de lignes conforme à la règle",
    async (_, issues) => {
      expect(ordres).toHaveLength(24);
      for (const ordre of ordres) {
        warn.mockClear();
        const { evenements, attendues } = await jouer(4, [0, 1, 2, 3, ...ordre.map((i) => 4 + i)], issues);
        expect(lignes(), JSON.stringify(evenements)).toHaveLength(attendues);
        lignes().forEach(verifierLigne);
      }
    },
  );
});

describe("cas écrits à la main", () => {
  it("échec commencé avant une réussite : aucune ligne, même si plusieurs échecs anciens arrivent après", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db, 60_000);
    const p = [repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)];
    await flush();
    lectures[3]!.reussir();
    await flush();
    lectures[0]!.echouer(0);
    lectures[2]!.echouer(1);
    lectures[1]!.echouer(2);
    await Promise.all(p);
    expect(lignes()).toEqual([]);
    // La panne n'est pas « ouverte » : la lecture suivante en échec écrit.
    const suivante = repo.problems(ADMIN);
    await flush();
    lectures[4]!.echouer(3);
    await suivante;
    expect(lignes()).toHaveLength(1);
    verifierLigne(lignes()[0]!);
  });

  it("réussite ancienne finie après une plus récente (Math.max) : l'échec d'entre les deux ne compte pas", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db, 60_000);
    const p = [repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)];
    await flush();
    lectures[2]!.reussir();
    await flush();
    lectures[0]!.reussir();
    await flush();
    lectures[1]!.echouer();
    expect(await Promise.all(p)).toEqual([PROBLEMES, [], PROBLEMES]);
    expect(lignes()).toEqual([]);
  });

  it("panne pendant une lecture lente qui finit en échec : une seule ligne", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db, 60_000);
    const lente = repo.problems(ADMIN);
    const rapide = repo.problems(ADMIN);
    await flush();
    lectures[1]!.echouer();
    await rapide;
    lectures[0]!.echouer();
    await lente;
    expect(lignes()).toHaveLength(1);
  });

  it("l'accès est refusé à un client et à l'équipe dans l'espace d'un client, sans lecture ni ligne", async () => {
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db, 60_000);
    const client: AccessContext = { userId: "u-client", role: "client", clientId: "client-a" };
    await expect(repo.problems(client)).rejects.toThrow();
    const dansEspace: AccessContext = { userId: "admin-qa", role: "admin", clientId: null, actingAsClientId: "client-a" };
    await expect(repo.problems(dansEspace)).rejects.toThrow();
    expect(lectures).toHaveLength(0);
    // Les refus n'ont pas consommé de numéro qui ferait ignorer une vraie panne.
    const p = repo.problems(ADMIN);
    await flush();
    lectures[0]!.echouer();
    await p;
    expect(lignes()).toHaveLength(1);
  });
});

describe("délais dépassés mélangés aux réussites et aux échecs", () => {
  it("délai dépassé commencé avant une réussite, réponse tardive de la base : rien", async () => {
    vi.useFakeTimers();
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const lente = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS - 10);
    const rapide = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(1);
    lectures[1]!.reussir();
    expect(await rapide).toEqual(PROBLEMES);
    await vi.advanceTimersByTimeAsync(20);
    expect(await lente).toEqual([]);
    // La base finit par répondre à la lecture coupée : sans effet.
    lectures[0]!.reussir();
    await vi.advanceTimersByTimeAsync(0);
    expect(lignes()).toEqual([]);
  });

  it("délai dépassé sans réussite : une ligne (code ETIMEDOUT), puis rien pour les délais suivants", async () => {
    vi.useFakeTimers();
    const { db } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const a = repo.problems(ADMIN);
    const b = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS + 1);
    expect(await a).toEqual([]);
    expect(await b).toEqual([]);
    const c = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS + 1);
    expect(await c).toEqual([]);
    expect(lignes()).toHaveLength(1);
    verifierLigne(lignes()[0]!);
    expect(lignes()[0]).toContain("ETIMEDOUT");
  });

  it("délai dépassé, réussite, échec réel, délai dépassé d'une lecture plus ancienne que la réussite : deux pannes au plus, ici une", async () => {
    vi.useFakeTimers();
    const { db, lectures } = fausseBase();
    const repo = databaseCompatibilityRepository(db);
    const premiere = repo.problems(ADMIN); // coupée par le délai, avant toute réussite : écrit
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS + 1);
    await premiere;
    expect(lignes()).toHaveLength(1);
    const ancienne = repo.problems(ADMIN); // part avant la réussite, coupée après
    await vi.advanceTimersByTimeAsync(10);
    const reussie = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(0);
    lectures[2]!.reussir();
    await reussie;
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    await ancienne;
    expect(lignes()).toHaveLength(1);
    const nouvelle = repo.problems(ADMIN); // part après la réussite : nouvelle panne
    await vi.advanceTimersByTimeAsync(0);
    lectures[3]!.echouer();
    await nouvelle;
    expect(lignes()).toHaveLength(2);
    lignes().forEach(verifierLigne);
  });
});
