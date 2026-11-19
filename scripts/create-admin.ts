// `npm run create-admin` : crée un compte admin (équipe Tevee) dans la base de
// DATABASE_URL, ou remplace son mot de passe s'il existe déjà (idempotent).
//
//   npm run create-admin                          → demande e-mail et mot de passe
//   npm run create-admin -- --email a@b.fr        → demande le mot de passe
//   npm run create-admin -- --email a@b.fr --password '…' [--name "Mehdi"]
//   … --force-postgres                            → obligatoire pour une base PostgreSQL
//
// Préférer l'invite : un mot de passe passé en argument reste dans
// l'historique du terminal. Le mot de passe n'est jamais affiché.
import { createInterface, type Interface } from "node:readline";
import { createAdmin } from "@/server/auth/bootstrap";

function argValue(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  if (i !== -1) return args[i + 1];
  const inline = args.find((a) => a.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

// Une seule interface et un itérateur de lignes pour toutes les questions :
// les lignes déjà reçues (entrée redirigée) sont gardées en attente.
let rl: Interface | undefined;
let lines: AsyncIterator<string> | undefined;
let hideInput = false;

async function ask(question: string, hidden = false): Promise<string> {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    const write = out._writeToOutput.bind(rl);
    // En mode masqué, n'affiche pas les caractères tapés.
    out._writeToOutput = (text: string) => {
      if (!hideInput) write(text);
    };
    lines = rl[Symbol.asyncIterator]();
  }
  process.stdout.write(question);
  hideInput = hidden;
  const next = await lines!.next();
  hideInput = false;
  if (hidden) process.stdout.write("\n");
  if (next.done) throw new Error("Entrée terminée avant la fin des questions.");
  // Le mot de passe est gardé tel quel (espaces compris), comme avec --password.
  return hidden ? next.value : next.value.trim();
}

async function main() {
  const email = argValue("--email") ?? (await ask("E-mail de l'admin : "));
  let password = argValue("--password");
  if (password === undefined) {
    password = await ask("Mot de passe (12 caractères minimum) : ", true);
    const confirm = await ask("Confirmez le mot de passe : ", true);
    if (confirm !== password) throw new Error("Les deux mots de passe ne correspondent pas.");
  }
  const result = await createAdmin(
    process.env.DATABASE_URL,
    { email, password, name: argValue("--name") },
    { forcePostgres: process.argv.includes("--force-postgres") },
  );
  if (result.created) {
    console.log(`Compte admin créé pour ${email.trim().toLowerCase()}.`);
  } else {
    console.log(`Le compte ${email.trim().toLowerCase()} existait déjà : son mot de passe a été remplacé et ses sessions fermées.`);
    if (!result.active) console.log("Attention : ce compte est désactivé, il ne pourra pas se connecter.");
  }
}

main()
  .catch((error: unknown) => {
    console.error("Échec :", error instanceof Error ? error.message : "erreur inconnue");
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
