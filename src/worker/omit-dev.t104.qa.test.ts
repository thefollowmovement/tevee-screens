// T104 — Test QA : le worker, la sauvegarde et la restauration démarrent avec
// une installation « npm ci --omit=dev » (README : « une installation
// `npm ci --omit=dev` le garde »).
//
// Simulation sans réseau : un dossier temporaire avec une copie de src/,
// scripts/, drizzle/, tsconfig.json, package.json, et un node_modules qui ne
// contient QUE les paquets de premier niveau que le lock n'a pas marqués
// « dev » / « devOptional » (liens vers node_modules du dépôt). Node est lancé
// avec --preserve-symlinks : la résolution reste dans ce node_modules réduit,
// un import d'une dépendance de développement (typescript, vitest, eslint…)
// échouerait donc par « Cannot find package ». Aucun fichier du code n'importe
// à la demande (`await import(…)`) : tout le graphe d'import est chargé au
// démarrage. Limite : un vrai `npm ci --omit=dev` reste à faire sur le serveur.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDatabase } from "@/server/db/unsafe-system";
import { RACINE, scriptNpm } from "@/test-utils/scripts-npm";

const DELAI = 180_000;
const DEV_ABSENTS = ["typescript", "vitest", "eslint", "drizzle-kit", "jsdom", "@playwright/test", "tailwindcss"];

let mock: MockXibo;
let dossier: string;
let app: string;
let base: string;
let stockage: string;

beforeAll(async () => {
  mock = await startMockXibo({ port: 0 });
  dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t104-omitdev-"));
  app = path.join(dossier, "app");
  base = path.join(dossier, "pglite");
  stockage = path.join(dossier, "stockage");
  mkdirSync(path.join(app, "node_modules"), { recursive: true });
  mkdirSync(stockage);
  for (const rel of ["src", "scripts", "drizzle"]) cpSync(path.join(RACINE, rel), path.join(app, rel), { recursive: true });
  for (const rel of ["tsconfig.json", "package.json", "package-lock.json"]) cpSync(path.join(RACINE, rel), path.join(app, rel));
  const lock = JSON.parse(readFileSync(path.join(RACINE, "package-lock.json"), "utf8")) as { packages: Record<string, { dev?: boolean; devOptional?: boolean }> };
  for (const [cle, entree] of Object.entries(lock.packages)) {
    if (!cle.startsWith("node_modules/") || cle.slice("node_modules/".length).includes("/node_modules/")) continue;
    if (entree.dev || entree.devOptional) continue;
    const source = path.join(RACINE, cle);
    if (!existsSync(source)) continue; // optionnel d'une autre plateforme
    mkdirSync(path.dirname(path.join(app, cle)), { recursive: true });
    symlinkSync(source, path.join(app, cle), "dir");
  }
  const handle = createDatabase(`pglite:${base}`);
  try {
    await handle.migrate();
  } finally {
    await handle.close();
  }
  writeFileSync(
    path.join(app, ".env.local"),
    [
      `DATABASE_URL=pglite:${base}`,
      `XIBO_URL=${mock.url}`,
      "XIBO_CLIENT_ID=exemple",
      "XIBO_CLIENT_SECRET=secret-factice-01",
      `STORAGE_DIR=${stockage}`,
      "WORKER_SYNC_INTERVAL_MS=60000",
      "WORKER_JOB_POLL_MS=200",
      "",
    ].join("\n"),
  );
}, DELAI);

afterAll(async () => {
  await mock?.stop();
  if (dossier) rmSync(dossier, { recursive: true, force: true });
});

/** La commande du script npm, avec --preserve-symlinks juste après `node`. */
function argsDuScript(nom: "worker" | "backup" | "restore"): string[] {
  const [programme, ...args] = scriptNpm(nom).split(" ");
  expect(programme).toBe("node");
  return ["--preserve-symlinks", "--preserve-symlinks-main", ...args];
}

const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "production" });

describe.skipIf(process.platform !== "linux")("T104 QA — installation sans dépendances de développement (simulée)", () => {
  it("le node_modules réduit contient tsx et esbuild, mais aucune dépendance de développement", () => {
    for (const nom of ["tsx", "esbuild", "drizzle-orm", "@electric-sql/pglite", "postgres"]) expect(existsSync(path.join(app, "node_modules", nom)), nom).toBe(true);
    for (const nom of DEV_ABSENTS) expect(existsSync(path.join(app, "node_modules", nom)), nom).toBe(false);
    // Témoin : dans ce dossier, une dépendance de développement est bien introuvable.
    const r = spawnSync(process.execPath, ["--preserve-symlinks", "--input-type=module", "-e", 'await import("typescript")'], { cwd: app, env: env(), encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Cannot find package 'typescript'/);
  });

  it(
    "worker : démarre, SIGTERM → « Arrêt propre du worker. », code 0, sans « Cannot find package »",
    async () => {
      let out = "";
      const w = spawn(process.execPath, argsDuScript("worker"), { cwd: app, env: env(), stdio: ["ignore", "pipe", "pipe"] });
      w.stdout.on("data", (d: Buffer) => (out += d.toString()));
      w.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const fin = new Promise<number | null>((resolve) => w.on("exit", (code) => resolve(code)));
      try {
        const limite = Date.now() + 120_000;
        while (!/Démarrage/.test(out)) {
          if (w.exitCode !== null) throw new Error(`arrêté (code ${w.exitCode}) avant le démarrage :\n${out}`);
          if (Date.now() > limite) throw new Error(`pas de démarrage :\n${out}`);
          await new Promise((r) => setTimeout(r, 50));
        }
        w.kill("SIGTERM");
        expect(await fin, out).toBe(0);
        expect(out).toContain("Arrêt propre du worker.");
        expect(out).not.toMatch(/Cannot find (package|module)/);
      } finally {
        if (w.exitCode === null) w.kill("SIGKILL");
      }
    },
    DELAI,
  );

  it.each([
    // Espace (éventuellement insécable) avant les deux-points : \s les accepte toutes.
    ["backup", /Échec de la sauvegarde\s:\sla sauvegarde est réservée à PostgreSQL\./],
    ["restore", /Échec de la restauration\s:\sla restauration est réservée à PostgreSQL\./],
  ] as const)(
    "%s : tous ses modules se chargent, puis le message attendu sur une base PGlite (code 1)",
    (nom, message) => {
      const r = spawnSync(process.execPath, argsDuScript(nom), { cwd: app, env: env(), encoding: "utf8", timeout: DELAI });
      const sortie = `${r.stdout}${r.stderr}`;
      expect(sortie).not.toMatch(/Cannot find (package|module)/);
      expect(sortie).toMatch(message);
      expect(r.status, sortie).toBe(1);
    },
    DELAI,
  );
});
