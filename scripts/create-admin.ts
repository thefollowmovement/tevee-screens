// `npm run create-admin` : crée un compte admin (équipe Tevee) dans la base de
// DATABASE_URL, ou remplace son mot de passe s'il existe déjà (idempotent).
//
//   npm run create-admin                          → demande e-mail et mot de passe
//   npm run create-admin -- --email a@b.fr        → demande le mot de passe
//   npm run create-admin -- --email a@b.fr --password '…' [--name "Mehdi"]
//   … --force-postgres                            → obligatoire pour une base PostgreSQL
//
// Lit .env.local (comme le worker). Refuse, avant de demander quoi que ce soit,
// une base en mémoire ou absente, et une base PostgreSQL en retard (T63) ;
// puis refuse une adresse invalide avant de demander le mot de passe (T200).
//
// Préférer l'invite : un mot de passe passé en argument reste dans
// l'historique du terminal. Le mot de passe n'est jamais affiché.
import { createInterface, type Interface } from "node:readline";
import { checkAdminDatabase, checkAdminEmail, createAdmin, describeEmailFix } from "@/server/auth/bootstrap";
import { ValidationError } from "@/server/auth/errors";
import { DatabaseConfigError } from "@/server/db/database-url";
import { describeDatabaseError } from "@/server/db/migration-state";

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
  if (next.done) throw new ValidationError("Entrée terminée avant la fin des questions.");
  // Le mot de passe est gardé tel quel (espaces compris), comme avec --password.
  return hidden ? next.value : next.value.trim();
}

async function main() {
  const options = { forcePostgres: process.argv.includes("--force-postgres") };
  await checkAdminDatabase(process.env.DATABASE_URL, options);
  const email = argValue("--email") ?? (await ask("E-mail de l'admin\u00a0: "));
  // T200 : adresse refusée tout de suite, avant les questions du mot de passe.
  const cleanEmail = checkAdminEmail(email);
  let password = argValue("--password");
  if (password === undefined) {
    password = await ask("Mot de passe (12 caractères minimum)\u00a0: ", true);
    const confirm = await ask("Confirmez le mot de passe\u00a0: ", true);
    if (confirm !== password) throw new ValidationError("Les deux mots de passe ne correspondent pas.");
  }
  const result = await createAdmin(
    process.env.DATABASE_URL,
    { email, password, name: argValue("--name") },
    options,
  );
  if (result.created) {
    console.log(`Compte admin créé pour ${cleanEmail}.`);
  } else {
    console.log(`Le compte ${cleanEmail} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.`);
    if (result.previousEmail !== undefined) console.log(describeEmailFix(result.previousEmail, cleanEmail));
    if (!result.active) console.log("Attention\u00a0: ce compte est désactivé, il ne pourra pas se connecter.");
  }
}

main()
  .catch((error: unknown) => {
    // Seuls nos propres messages sont recopiés : ceux de la base peuvent citer
    // l'adresse, l'utilisateur ou les valeurs d'une requête.
    const known = error instanceof DatabaseConfigError || error instanceof ValidationError;
    console.error("Échec\u00a0:", known ? error.message : describeDatabaseError(error));
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
