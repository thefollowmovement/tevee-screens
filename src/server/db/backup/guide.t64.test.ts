// T64 : docs/installation.md (sauvegarde, retour en arrière) suit le code.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const lire = (fichier: string) => readFileSync(path.join(ROOT, fichier), "utf8");
const guide = lire("docs/installation.md");
const partie = (titre: string) => {
  const debut = guide.indexOf(`## ${titre}`);
  expect(debut).toBeGreaterThan(-1);
  return guide.slice(debut, guide.indexOf("\n## ", debut + 1));
};
const commandes = (texte: string) => [...texte.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");

it("service de nuit : mêmes options que npm run backup, utilisateur tevee, rattrapage après un arrêt", () => {
  const section = partie("10. Sauvegarde automatique");
  const script = /ExecStart=.* (\S+)$/m.exec(section)![1]!;
  expect(existsSync(path.join(ROOT, script))).toBe(true);
  expect((JSON.parse(lire("package.json")) as { scripts: Record<string, string> }).scripts.backup).toContain(`--conditions=react-server --env-file-if-exists=.env.local --import tsx ${script}`);
  // T104 : la commande de npm run backup, sans npm, avec --env-file (le service refuse de partir sans .env.local).
  const backup = (JSON.parse(lire("package.json")) as { scripts: Record<string, string> }).scripts.backup!;
  expect(backup).toBe(`node --conditions=react-server --env-file-if-exists=.env.local --import tsx ${script}`);
  expect(section).toContain(`\nExecStart=/usr/bin/${backup.replace("--env-file-if-exists=", "--env-file=")}\n`);
  for (const ligne of ["Type=oneshot", "User=tevee", "WorkingDirectory=/srv/tevee/app", "--conditions=react-server --env-file=.env.local --import tsx", "OnCalendar=*-*-* 03:30:00 Europe/Paris", "Persistent=true"]) {
    expect(section).toContain(ligne);
  }
  expect(section).toMatch(/ne contient pas[\s\S]*\.env\.local/);
});

it("le dossier des sauvegardes est créé pour tevee, au chemin réglé dans .env.local", () => {
  const dossier = /^BACKUP_DIR=(.+)$/m.exec(guide)![1]!;
  expect(guide).toContain(`sudo install -d -o tevee -g tevee -m 700 ${dossier}\n`);
  expect(lire(".env.example")).toMatch(/^BACKUP_KEEP_DAYS=30$/m);
});

it("revenir en arrière : on renomme, on ne supprime jamais ; tout est prêt avant la restauration", () => {
  const texte = commandes(partie("Revenir en arrière"));
  expect(texte).not.toMatch(/dropdb|DROP|\brm\b/i);
  const ordre = ["systemctl stop", "RENAME TO tevee_avant_retour_", "createdb --owner=tevee", "sudo mv /var/lib/tevee-screens ", "install -d -o tevee", "git checkout CODE-NOTE", "npm ci", "npm run restore -- /var/backups/tevee/sauvegarde-DATE-NOTEE --force-postgres", "npm run db:migrate", "npm run build", "systemctl start"];
  const places = ordre.map((c) => texte.indexOf(c));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
});

it("T75a, revenir en arrière : chaque bloc qui ouvre une session tevee la referme, et n'utilise sudo qu'en dehors", () => {
  const blocs = [...partie("Revenir en arrière").matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)].map((m) => m[1]!.trim().split("\n"));
  expect(blocs.filter((bloc) => bloc.some((l) => l.includes("git show CODE-NOTE")))).toHaveLength(1);
  for (const bloc of blocs) {
    let tevee = false;
    for (const ligne of bloc) {
      if (ligne.startsWith("sudo")) expect(tevee, ligne).toBe(false);
      if (ligne === "sudo -iu tevee") tevee = true;
      if (ligne === "exit") tevee = false;
      if (/^(git|npm|cd) /.test(ligne)) expect(tevee, ligne).toBe(true);
    }
    expect(tevee, bloc.join("\n")).toBe(false);
  }
});

it("T75a, disque à part : vérifier avec df avant de lancer une sauvegarde", () => {
  for (const titre of ["10. Sauvegarde automatique", "Pannes courantes"]) expect(partie(titre)).toContain("`df -h /var/backups/tevee`");
  const panne = guide.split("\n").find((l) => l.startsWith("| « Le dossier ne contient plus cette sauvegarde"))!;
  expect(panne.indexOf("df -h")).toBeLessThan(panne.indexOf("systemctl start tevee-sauvegarde"));
  expect(panne).toContain("moins de 26 heures");
});
