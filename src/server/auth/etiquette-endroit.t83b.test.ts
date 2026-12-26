// T83b — erreur sans code : l'étiquette ajoute l'endroit du bug, et rien
// d'autre de la pile. Un message piégé qui imite la pile ne fait rien passer.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { safeErrorLabel, safeFailure } from "./safe-log";

const WITNESS = "zoe.temoin@example.com";
const FAKE = "    at zoe (/srv/app/src/server/temoin.ts:12:34)";
const HERE = "src/server/auth/etiquette-endroit.t83b.test.ts";

/** Erreur dont la pile est celle qu'écrirait Node : en-tête puis ces appels. */
function withStack(lines: string[], message = `Cannot read ${WITNESS}`, header = `TypeError: ${message}`): TypeError {
  const error = new TypeError(message);
  error.stack = [header, ...lines].join("\n");
  return error;
}

describe("endroit du bug", () => {
  it("vraie erreur : fichier et ligne de notre code, sans le début du chemin", () => {
    let error: unknown;
    try {
      (undefined as unknown as { nom: () => void }).nom();
    } catch (e) {
      error = e;
    }
    const line = /etiquette-endroit\.t83b\.test\.ts:(\d+)/.exec((error as Error).stack!)![1];
    expect(safeErrorLabel(error)).toBe(`TypeError (${HERE}:${line})`);
  });

  it.each([
    ["source", ["    at async creerClient (/srv/tevee/src/app/admin/gestion-actions.ts:186:11)"], "src/app/admin/gestion-actions.ts:186"],
    ["dossiers de Next", ["    at /srv/tevee/src/app/(client)/ecrans/[id]/actions.ts:7:3"], "src/app/(client)/ecrans/[id]/actions.ts:7"],
    ["adresse file://", ["    at x (file:///srv/tevee/src/worker/loop.ts:9:1)"], "src/worker/loop.ts:9"],
    ["serveur rangé dans un dossier « src »", ["    at x (/home/src/app/tevee/src/server/x.ts:9:1)"], "src/server/x.ts:9"],
    [
      "bibliothèques et Node ignorés",
      [
        "    at PgliteSession.query (/srv/tevee/node_modules/drizzle-orm/src/server/session.ts:1:1)",
        "    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)",
        "    at async Promise.all (index 0)",
        "    at new Foo (/srv/tevee/src/server/foo.ts:3:9)",
      ],
      "src/server/foo.ts:3",
    ],
    // Code construit : quelques lignes énormes, la colonne est indispensable.
    ["construit (production)", ["    at d (/srv/tevee/.next/server/chunks/ssr/[root-of-the-server]__0a1b~c._.js:3:41877)"], ".next/server/chunks/ssr/[root-of-the-server]__0a1b~c._.js:3:41877"],
    ["construit, nom avec espace", ["    at /srv/tevee/.next/server/chunks/[worker thread]-src_server_x_ts_1f._.js:1:90"], ".next/server/chunks/[worker thread]-src_server_x_ts_1f._.js:1:90"],
    [
      "construit : bibliothèques et outils de Next ignorés",
      [
        "    at a (/srv/tevee/.next/server/chunks/node_modules_drizzle-orm_9f._.js:1:5)",
        "    at b (/srv/tevee/.next/server/chunks/ssr/[turbopack]_runtime.js:850:9)",
        "    at c (/srv/tevee/.next/server/chunks/ssr/src_app_admin_gestion-actions_ts_1f._.js:1:77)",
      ],
      ".next/server/chunks/ssr/src_app_admin_gestion-actions_ts_1f._.js:1:77",
    ],
    ["version autonome", ["    at a (/srv/t/.next/standalone/.next/server/app/page.js:2:5)"], ".next/server/app/page.js:2:5"],
  ])("%s", (_case, lines, place) => {
    expect(safeErrorLabel(withStack(lines))).toBe(`TypeError (${place})`);
  });

  it("un code suffit : pas d'endroit", () => {
    const error = Object.assign(withStack([FAKE]), { code: "ECONNREFUSED" });
    expect(safeErrorLabel(error)).toBe("ECONNREFUSED");
  });
});

describe("rien d'autre ne passe", () => {
  it.each([
    ["aucun appel dans notre code", withStack(["    at x (/opt/autre/index.js:1:1)", "    at <anonymous>"])],
    ["adresse e-mail dans le chemin", withStack([`    at x (/srv/tevee/src/server/${WITNESS}.ts:1:1)`])],
    ["pas de numéro de ligne", withStack(["    at x (/srv/tevee/src/server/temoin.ts)"])],
    ["texte après l'appel", withStack([`${FAKE} ${WITNESS}`])],
    ["ligne qui n'est pas un appel", withStack([WITNESS, FAKE])],
    ["message changé après coup", Object.assign(withStack([FAKE]), { message: "autre" })],
    ["message effacé après coup", Object.assign(withStack([FAKE]), { message: "" })],
    ["en-tête inattendu", withStack([FAKE], "x", `${WITNESS}: x`)],
    ["pile absente", Object.assign(new TypeError(WITNESS), { stack: undefined })],
    ["pile qui n'est pas un texte", Object.assign(new TypeError(WITNESS), { stack: { toString: () => FAKE } })],
    ["pile qui lève à la lecture", Object.defineProperty(new TypeError(WITNESS), "stack", { get: () => { throw new Error(WITNESS); } })],
  ])("%s : le nom seul", (_case, error) => {
    expect(safeErrorLabel(error)).toBe("TypeError");
  });

  it.each([
    ["une ligne", `x\n${FAKE}`],
    ["plusieurs lignes", `${WITNESS}\n${FAKE}\n${FAKE}`],
    ["message qui commence par la ligne", `\n${FAKE}`],
    ["message qui recopie l'en-tête", `TypeError: x\n${FAKE}`],
    ["requête de Drizzle", `Failed query: insert\nparams: ${WITNESS}\n${FAKE}`],
    ["fins de ligne Windows", `x\r\n${FAKE}\r`],
  ])("message piégé (%s) : l'endroit est le vrai, jamais celui du message", (_case, message) => {
    expect(safeErrorLabel(new TypeError(message))).toMatch(/^TypeError \(src\/server\/auth\/etiquette-endroit\.t83b\.test\.ts:\d+\)$/);
    // Même chose avec la pile brute de Node (autre contexte : ni Vitest ni ses sources).
    const raw = runInNewContext("try { throw new E(m) } catch (e) { e }", { E: TypeError, m: message }) as TypeError;
    expect(safeErrorLabel(raw)).not.toMatch(/temoin/);
    // Et sans aucun vrai appel derrière : rien.
    expect(safeErrorLabel(withStack([], message))).toBe("TypeError");
  });

  it("l'erreur de remplacement : son texte et sa propre pile, sans cause", () => {
    const error = safeFailure("Création d'un client", new Error(WITNESS, { cause: Object.assign(new Error(WITNESS), { code: "57P01" }) }));
    expect(error.message).toBe("Création d'un client impossible\u00a0: 57P01.");
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack"]);
    expect(error.stack).not.toContain(WITNESS);
  });
});
