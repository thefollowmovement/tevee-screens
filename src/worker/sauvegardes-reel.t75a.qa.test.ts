// QA T75a, parcours réel : vrai PostgreSQL, vrai worker (même commande que le
// service systemd du guide), vraie `npm run backup`, Xibo simulé, faux serveur
// d'e-mail local. Se passe si PostgreSQL n'est pas installé.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AVANCE_ENV, joursAvance } from "../../scripts/horloge-avancee.mjs";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { backup } from "@/server/db/backup/backup";
import { migrateDatabase } from "@/server/db/migrate-database";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const H = 3_600_000;
const DELAI = 240_000;

// Horloge des tests avancée (T38) : PostgreSQL et le worker, eux, gardent la vraie.
describe.skipIf(!POSTGRES_BIN || joursAvance(process.env[AVANCE_ENV]) > 0)("QA T75a : vrai worker, vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let mock: MockXibo;
  let smtp: Server;
  let client: ReturnType<typeof postgres>;
  let root: string;
  let dir: string;
  let env: Record<string, string>;
  const mails: string[] = [];

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-QA-75a");
    await pg.creerBase("tevee");
    await migrateDatabase(pg.url("tevee"));
    client = postgres(pg.url("tevee"), { max: 1, onnotice: () => {} });
    mock = await startMockXibo();
    smtp = createServer((socket) => {
      let corps: string | null = null;
      socket.on("error", () => {});
      socket.write("220 smtp.example.com\r\n");
      socket.on("data", (morceau) => {
        for (const ligne of morceau.toString().split("\r\n")) {
          if (corps !== null) {
            if (ligne === ".") {
              mails.push(corps);
              corps = null;
              socket.write("250 ok\r\n");
            } else corps += `${ligne}\n`;
          } else if (/^DATA/i.test(ligne)) {
            corps = "";
            socket.write("354 go\r\n");
          } else if (/^QUIT/i.test(ligne)) socket.end("221 bye\r\n");
          else if (ligne) socket.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((fini) => smtp.listen(0, "127.0.0.1", fini));
    root = mkdtempSync(path.join(os.tmpdir(), "tevee-t75a-reel-"));
    dir = path.join(root, "disque");
    mkdirSync(dir);
    mkdirSync(path.join(root, "stockage"));
    writeFileSync(path.join(root, "stockage/a.jpg"), "a");
    env = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DATABASE_URL: pg.url("tevee"),
      STORAGE_DIR: path.join(root, "stockage"),
      BACKUP_DIR: dir,
      XIBO_URL: mock.url,
      XIBO_CLIENT_ID: MOCK_XIBO_CLIENT_ID,
      XIBO_CLIENT_SECRET: MOCK_XIBO_CLIENT_SECRET,
      WORKER_SYNC_INTERVAL_MS: "300",
      WORKER_JOB_POLL_MS: "100",
      STORAGE_LOW_FREE_MB: "0",
      STORAGE_RESERVE_MB: "0",
      ALERT_SMTP_URL: `smtp://127.0.0.1:${(smtp.address() as { port: number }).port}`,
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee-screens@example.com",
    };
  }, DELAI);
  afterAll(async () => {
    await client?.end();
    await mock?.stop();
    if (smtp) await new Promise((fini) => smtp.close(fini));
    await pg?.arreter();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const etat = async () => (await client`select * from service_state`)[0] as Record<string, unknown> | undefined;
  const alertes = async () => (await client`select resolved from alerts where type = 'backup_late' order by created_at`).map((a) => a.resolved as boolean);
  const mailsSauvegarde = () => mails.filter((m) => /Pas de sauvegarde|sauvegarde_?r=C3=A9cente|backup_late|BACKUP_DIR|tevee-sauvegarde/i.test(m));

  /** Démarre le worker, attend son premier contrôle et `tours` synchros de plus, l'arrête comme systemd. */
  async function demarrage(attendre: () => Promise<void> = async () => {}) {
    const avant = new Date();
    const enfant = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "src/worker/index.ts"], {
      cwd: ROOT,
      env: { ...env, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let sortie = "";
    enfant.stdout.on("data", (d) => (sortie += d));
    enfant.stderr.on("data", (d) => (sortie += d));
    const fin = new Promise<number | null>((resolve) => enfant.once("exit", resolve));
    try {
      let premier = 0;
      await vi.waitFor(
        async () => {
          const [coeur] = await client`select last_run_at from service_heartbeat`;
          if (!coeur || (coeur.last_run_at as Date) < avant) throw new Error(`pas encore de synchro : ${sortie.slice(-500)}`);
          premier ||= Date.now();
          // Le contrôle suit la première synchro ; l'e-mail aussi. Quelques tours de marge.
          if (Date.now() - premier < 1500) throw new Error("encore un peu");
        },
        { timeout: 40_000, interval: 100 },
      );
      await attendre();
    } finally {
      enfant.kill("SIGTERM");
    }
    expect(await fin, sortie).toBe(0);
    expect(sortie).not.toMatch(/Contrôle des sauvegardes interrompu/);
    return sortie;
  }

  const sauver = () =>
    new Promise<void>((resolve, reject) => {
      const enfant = spawn("npm", ["run", "backup"], { cwd: ROOT, env: { ...env, NODE_ENV: "production" }, stdio: ["ignore", "pipe", "pipe"] });
      let sortie = "";
      enfant.stdout.on("data", (d) => (sortie += d));
      enfant.stderr.on("data", (d) => (sortie += d));
      enfant.once("close", (code) => (code === 0 ? resolve() : reject(new Error(sortie))));
    });

  it(
    "machine rallumée en retard : rien au premier démarrage, un e-mail au suivant 15 min après ; sauvegarde : fermée ; disque débranché puis rebranché",
    async () => {
      // Sauvegarde vieille de 30 h, faite avec le vrai pg_dump.
      const vieille = new Date(Date.now() - 30 * H);
      await backup({ env: { ...env, NODE_ENV: "production" }, now: () => vieille });

      await demarrage();
      expect(await etat()).toMatchObject({ backup_status: "found", backup_last_at: vieille, backup_late_since: null });
      expect(await alertes()).toEqual([]);
      const vu = (await etat())!.backup_checked_at as Date;
      await demarrage(); // relancé tout de suite : on attend toujours, depuis le premier constat
      expect((await etat())!.backup_checked_at).toEqual(vu);
      expect(await alertes()).toEqual([]);
      expect(mailsSauvegarde()).toEqual([]);

      // Un quart d'heure passe (la date du premier constat recule d'autant).
      await client`update service_state set backup_checked_at = backup_checked_at - interval '15 minutes'`;
      const sortie = await demarrage(() => vi.waitFor(() => expect(mailsSauvegarde()).toHaveLength(1), { timeout: 20_000 }));
      expect(sortie).toMatch(/alerte ouverte/);
      expect(await alertes()).toEqual([false]);

      await sauver();
      expect(await demarrage()).toMatch(/alerte fermée/);
      expect(await alertes()).toEqual([true]);
      const derniere = (await etat())!.backup_last_at as Date;

      // Le disque se débranche : il reste un dossier vide.
      renameSync(dir, `${dir}-ailleurs`);
      mkdirSync(dir);
      await demarrage();
      expect(await etat()).toMatchObject({ backup_status: "none", backup_last_at: derniere, backup_missing_since: null, backup_late_since: null });
      rmSync(dir, { recursive: true });
      renameSync(`${dir}-ailleurs`, dir);
      await demarrage();
      expect(await etat()).toMatchObject({ backup_status: "found", backup_last_at: derniere, backup_late_since: null });
      expect(await alertes()).toEqual([true]);
      expect(mailsSauvegarde()).toHaveLength(1);
    },
    DELAI,
  );
});
