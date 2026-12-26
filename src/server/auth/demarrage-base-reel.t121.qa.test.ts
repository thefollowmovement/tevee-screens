// T121 (QA) : relecture de la base en arrière-plan avec de VRAIS sockets, sans
// simulation de la lecture : port fermé, serveur muet, socket locale absente,
// processus à part (la minuterie ne le retient pas), et vrai PostgreSQL qui
// « revient » derrière un relais local (sauté si PostgreSQL n'est pas installé).
// On attend des états (connexions vues, messages), avec une borne large.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "@/server/db/unsafe-system";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { DATABASE_BACK_MESSAGE, type DatabaseRecheck, exitOnOutdatedDatabase, stopDatabaseRecheck } from "./startup";

const UTILISATEUR = "qa_gerant_t121";
const MDP = "Secret-QA-T121";
const SECRETS = new RegExp(`${MDP}|${UTILISATEUR}|Mdp-QA-T121|Mauvais-Mdp-QA|gerant_base`);
const DEMARRAGE = { totalMs: 400, attemptMs: 200, pauseMs: 50 };

function portLibre(): Promise<number> {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once("error", reject);
    serveur.listen(0, "127.0.0.1", () => {
      const { port } = serveur.address() as net.AddressInfo;
      serveur.close(() => resolve(port));
    });
  });
}

type Mode = "fermer" | "muet" | { cible: number };
type Connexion = { ouverte: number; fermee?: number };

/** Relais local sur `port` : coupe aussitôt, ne répond jamais, ou relaie vers un vrai PostgreSQL. */
async function relais(port: number, mode: Mode) {
  const connexions: Connexion[] = [];
  const sockets = new Set<net.Socket>();
  let ouvertes = 0;
  let maxOuvertes = 0;
  const serveur = net.createServer((s) => {
    const c: Connexion = { ouverte: Date.now() };
    connexions.push(c);
    sockets.add(s);
    maxOuvertes = Math.max(maxOuvertes, ++ouvertes);
    s.on("error", () => {});
    s.on("close", () => {
      c.fermee = Date.now();
      ouvertes--;
      sockets.delete(s);
    });
    if (mode === "fermer") s.destroy();
    // Muet : on lit (sans répondre) pour voir la fermeture côté client.
    else if (mode === "muet") s.resume();
    else {
      const d = net.connect(mode.cible, "127.0.0.1");
      d.on("error", () => s.destroy());
      d.on("close", () => s.destroy());
      s.on("close", () => d.destroy());
      s.pipe(d);
      d.pipe(s);
    }
  });
  await new Promise<void>((resolve, reject) => {
    serveur.once("error", reject);
    serveur.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    connexions,
    maxOuvertes: () => maxOuvertes,
    fermer: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        serveur.close(() => resolve());
      }),
  };
}

async function attendreQue(condition: () => boolean, bornesMs = 15_000) {
  const fin = Date.now() + bornesMs;
  while (!condition()) {
    if (Date.now() > fin) throw new Error("condition jamais remplie");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let erreurs: string[];
let avertissements: string[];
let infos: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;
const warn = (m: string) => void avertissements.push(m);
const relecture = (intervalMs: number, attemptMs: number): DatabaseRecheck => ({
  intervalMs,
  attemptMs,
  log: (m) => void infos.push(m),
});
const tout = () => [...erreurs, ...avertissements, ...infos].join("\n");
const aFermer: { fermer: () => Promise<void> }[] = [];

beforeEach(() => {
  erreurs = [];
  avertissements = [];
  infos = [];
  exit = vi.fn<(code: number) => void>();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
});
afterEach(async () => {
  stopDatabaseRecheck();
  for (const r of aFermer.splice(0)) await r.fermer();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("T121 QA : vrais sockets, sans PostgreSQL", () => {
  it("port fermé : démarrage borné, puis relectures silencieuses dès que quelque chose écoute (une connexion à la fois)", async () => {
    const port = await portLibre();
    vi.stubEnv("DATABASE_URL", `postgres://${UTILISATEUR}:${MDP}@127.0.0.1:${port}/tevee_qa`);
    const t0 = Date.now();
    await exitOnOutdatedDatabase(exit, warn, DEMARRAGE, relecture(100, 300));
    expect(Date.now() - t0).toBeLessThan(DEMARRAGE.totalMs + DEMARRAGE.attemptMs + 2_000);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/ne répond pas \(code ECONNREFUSED\).*revérifiée en arrière-plan/);
    const r = await relais(port, "fermer");
    aFermer.push(r);
    await attendreQue(() => r.connexions.length >= 3);
    expect(r.maxOuvertes()).toBe(1);
    expect(avertissements).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
    expect(tout()).not.toMatch(SECRETS);
    expect(stopDatabaseRecheck()).toBe(true);
  }, 30_000);

  it("serveur muet (accepte, ne répond jamais) : chaque essai coupé après son délai, jamais deux en même temps, 1 intervalle entre deux", async () => {
    const port = await portLibre();
    const r = await relais(port, "muet");
    aFermer.push(r);
    vi.stubEnv("DATABASE_URL", `postgres://${UTILISATEUR}:${MDP}@127.0.0.1:${port}/tevee_qa`);
    await exitOnOutdatedDatabase(exit, warn, { totalMs: 300, attemptMs: 300, pauseMs: 50 }, relecture(100, 400));
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/ne répond pas \(code (ETIMEDOUT|CONNECT_TIMEOUT)\).*revérifiée/);
    const avant = r.connexions.length;
    await attendreQue(() => r.connexions.length >= avant + 3 && r.connexions.slice(0, avant + 2).every((c) => c.fermee));
    stopDatabaseRecheck();
    const relues = r.connexions.slice(avant, avant + 2);
    for (const c of relues) expect(c.fermee! - c.ouverte).toBeLessThan(400 + 1_000);
    expect(r.connexions[avant + 1]!.ouverte - relues[0]!.ouverte).toBeGreaterThanOrEqual(400 + 100 - 50);
    expect(r.maxOuvertes()).toBe(1);
    expect(avertissements).toHaveLength(1);
    expect(tout()).not.toMatch(SECRETS);
  }, 30_000);

  it("socket locale absente (ENOENT à la connexion) : traitée comme injoignable, relecture lancée", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t121-socket-"));
    try {
      vi.stubEnv("DATABASE_URL", `postgres://${UTILISATEUR}:${MDP}@localhost/tevee_qa?host=${dossier}/absent`);
      await exitOnOutdatedDatabase(exit, warn, DEMARRAGE, relecture(100, 300));
      expect(avertissements).toHaveLength(1);
      expect(avertissements[0]).toMatch(/ne répond pas \(code ENOENT\).*revérifiée en arrière-plan/);
      expect(tout()).not.toMatch(SECRETS);
      expect(tout()).not.toContain(dossier);
      await pause(350);
      expect(avertissements).toHaveLength(1);
      expect(stopDatabaseRecheck()).toBe(true);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }, 30_000);

  it("processus à part : la relecture ne retient pas le processus, qui se termine seul (code 0) ; plus aucune connexion après", async () => {
    const port = await portLibre();
    const r = await relais(port, "fermer");
    aFermer.push(r);
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t121-enfant-"));
    try {
      const script = path.join(dossier, "enfant.mts");
      const startup = path.resolve("src/server/auth/startup.ts");
      writeFileSync(
        script,
        [
          `import { exitOnOutdatedDatabase } from ${JSON.stringify(startup)};`,
          `await exitOnOutdatedDatabase(undefined, undefined, { totalMs: 300, attemptMs: 200, pauseMs: 50 }, { intervalMs: 50, attemptMs: 300 });`,
          `console.log("démarrage rendu");`,
          `setTimeout(() => console.log("garde finie"), 1500);`,
        ].join("\n"),
      );
      const t0 = Date.now();
      const enfant = spawn(path.resolve("node_modules/.bin/tsx"), [script], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: `postgres://${UTILISATEUR}:${MDP}@127.0.0.1:${port}/tevee_qa` },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let sortie = "";
      enfant.stdout.on("data", (d) => void (sortie += String(d)));
      enfant.stderr.on("data", (d) => void (sortie += String(d)));
      const code = await new Promise<number | null>((resolve) => enfant.once("exit", (c) => resolve(c)));
      const duree = Date.now() - t0;
      expect(code).toBe(0);
      expect(sortie).toMatch(/revérifiée en arrière-plan[\s\S]*démarrage rendu[\s\S]*garde finie/);
      expect(sortie.match(/Attention/g)).toHaveLength(1);
      expect(sortie).not.toMatch(SECRETS);
      // Démarrage (0,3 s) + garde (1,5 s) + chargement de tsx : la minuterie unref ne prolonge rien.
      expect(duree).toBeLessThan(15_000);
      const pendant = r.connexions.length;
      expect(pendant).toBeGreaterThanOrEqual(5); // relectures toutes les 50 ms pendant la garde
      await pause(400);
      expect(r.connexions.length).toBe(pendant);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(!POSTGRES_BIN)("T121 QA : vrai PostgreSQL qui revient derrière un relais", () => {
  let pg: PostgresReel;
  const urlVia = (port: number, base: string, mdp = "Mdp-QA-T121") => `postgres://gerant_base:${mdp}@127.0.0.1:${port}/${base}`;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-QA-T121");
    await pg.creerBase("qa_t121_ajour");
    await pg.creerBase("qa_t121_vide");
    const handle = createDatabase(pg.url("qa_t121_ajour"));
    await handle.migrate();
    await handle.close();
  }, 120_000);
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);

  /** Démarrage sur un port où rien n'écoute, puis la « base » revient (relais vers le vrai PostgreSQL). */
  async function revenir(base: string, mdp?: string) {
    const port = await portLibre();
    vi.stubEnv("DATABASE_URL", urlVia(port, base, mdp));
    await exitOnOutdatedDatabase(exit, warn, DEMARRAGE, relecture(100, 3_000));
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/revérifiée en arrière-plan/);
    const r = await relais(port, { cible: pg.port });
    aFermer.push(r);
    return r;
  }

  it("revenue à jour : une ligne « répond de nouveau », pas d'arrêt, plus aucune connexion ensuite", async () => {
    const r = await revenir("qa_t121_ajour");
    await attendreQue(() => infos.length > 0);
    expect(infos).toEqual([DATABASE_BACK_MESSAGE]);
    expect(exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    // Grappe de test en LC_ALL=C : lignes de compatibilité T14zd possibles, jamais autre chose.
    expect(avertissements.slice(1).every((m) => m.startsWith("Attention\u00a0: "))).toBe(true);
    const vues = r.connexions.length;
    await pause(500);
    expect(r.connexions.length).toBe(vues);
    expect(stopDatabaseRecheck()).toBe(false);
    expect(tout()).not.toMatch(SECRETS);
  }, 30_000);

  it("revenue en retard (base sans migrations) : message d'arrêt, exit(1), rien d'écrit dans la base, plus aucune connexion", async () => {
    const r = await revenir("qa_t121_vide");
    await attendreQue(() => exit.mock.calls.length > 0);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toHaveLength(1);
    expect(erreurs[0]).toMatch(/^La base de données répond de nouveau, mais le serveur s'arrête\. La base de données est en retard/);
    expect(infos).toEqual([]);
    const vues = r.connexions.length;
    await pause(500);
    expect(r.connexions.length).toBe(vues);
    const client = postgres(pg.url("qa_t121_vide"), { max: 1, onnotice: () => {} });
    try {
      const [ligne] = await client`select count(*)::int as n from pg_namespace where nspname = 'drizzle'`;
      const [tables] = await client`select count(*)::int as n from pg_tables where schemaname not in ('pg_catalog', 'information_schema')`;
      expect(ligne!.n).toBe(0);
      expect(tables!.n).toBe(0);
    } finally {
      await client.end({ timeout: 1 });
    }
    expect(tout()).not.toMatch(SECRETS);
  }, 30_000);

  it("revenue mais mot de passe refusé : un seul avertissement sans secret, arrêt des essais", async () => {
    const r = await revenir("qa_t121_ajour", "Mauvais-Mdp-QA");
    await attendreQue(() => avertissements.length > 1);
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]).toMatch(/refuse la connexion \(code 28P01\).*La vérification en arrière-plan s'arrête\.$/);
    const vues = r.connexions.length;
    await pause(500);
    expect(r.connexions.length).toBe(vues);
    expect(exit).not.toHaveBeenCalled();
    expect(tout()).not.toMatch(SECRETS);
  }, 30_000);

  it("injoignable → base absente (autre erreur) → base créée et à jour : la relecture s'est arrêtée à l'erreur, la base n'est plus lue", async () => {
    const r = await revenir("qa_t121_tardive");
    await attendreQue(() => avertissements.length > 1);
    expect(avertissements[1]).toMatch(/n'existe pas \(code 3D000\).*s'arrête\.$/);
    await pg.creerBase("qa_t121_tardive");
    const vues = r.connexions.length;
    await pause(500);
    expect(r.connexions.length).toBe(vues);
    expect(infos).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  }, 30_000);
});
