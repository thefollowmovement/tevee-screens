// T173 (QA) : cas limites des ajouts T173 au contrôle « arrêt de publication sans alerte »
// (`arrets-sans-alerte.t61.test.ts`) : `fail(…, false)`, `require()`, clés en gabarit,
// message « fichier:ligne », garde-fou de `docs/decisions.md`. Comme dans
// `arrets-sans-alerte.t124.qa.test.ts`, les fonctions du test du développeur (non exportées)
// sont reprises de son fichier (texte entre l'import de `./state` et la lecture du disque),
// compilées et exécutées ici, sans copie ; le garde-fou documentaire est repris de même
// (corps de son `it`). Aucun fichier du dépôt n'est modifié : tout se fait en mémoire.
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as state from "./state";

interface Files {
  read(path: string): string;
  exists(path: string): boolean;
}

interface Control {
  ENTRY: string;
  disk: Files;
  workerModules(entry: string, files: Files): string[];
  stopsWithoutAlert(code: string, fileName?: string): string[];
  unknownStops(code: string, fileName?: string): string[];
  unknownStopsIn(modules: string[], files: Files): string[];
}

const SOURCE = readFileSync("src/server/publish/arrets-sans-alerte.t61.test.ts", "utf8");
const changed = "arrets-sans-alerte.t61.test.ts a changé de forme : reprendre l'extraction de ce test QA";
const compile = (body: string) => ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function loadControl(): Control {
  const start = SOURCE.indexOf('import * as state from "./state";');
  const end = SOURCE.indexOf("const modules = workerModules(ENTRY, disk);");
  if (start < 0 || end < 0) throw new Error(changed);
  const js = compile(SOURCE.slice(SOURCE.indexOf("\n", start) + 1, end));
  const build = new Function(
    "ts",
    "posix",
    "readFileSync",
    "existsSync",
    "state",
    `${js}\nreturn { ENTRY, disk, workerModules, stopsWithoutAlert, unknownStops, unknownStopsIn };`,
  ) as (...deps: unknown[]) => Control;
  return build(ts, posix, readFileSync, existsSync, state);
}

/** Corps du garde-fou T173 (6) du test t61, rejouable sur une décision et une liste en mémoire. */
type Guard = (disk: Files, modules: string[], path: typeof posix, check: typeof expect) => void;
function loadGuard(): Guard {
  const title = 'it("chaque fichier nommé dans la décision T124 (« Fichiers lus ») est encore lu", () => {';
  const start = SOURCE.indexOf(title);
  const end = SOURCE.indexOf("\n});", start);
  if (start < 0 || end < 0) throw new Error(changed);
  const js = compile(SOURCE.slice(start + title.length, end));
  return new Function("disk", "modules", "posix", "expect", js) as Guard;
}

const control = loadControl();
const guard = loadGuard();
const { ENTRY } = control;
const realModules = control.workerModules(ENTRY, control.disk);

const memory = (tree: Record<string, string>): Files => ({
  read: (path) => {
    if (!(path in tree)) throw new Error(`lecture inattendue : ${path}`);
    return tree[path];
  },
  exists: (path) => path in tree,
});

/** Le vrai dépôt, avec `path` remplacé en mémoire par `transform(contenu)`. */
const diskWithChange = (path: string, transform: (code: string) => string): Files => ({
  read: (p) => (p === path ? transform(readFileSync(p, "utf8")) : readFileSync(p, "utf8")),
  exists: (p) => existsSync(p),
});

const lineOfText = (code: string, needle: string) => {
  const index = code.indexOf(needle);
  if (index < 0) throw new Error(`« ${needle} » introuvable : choisir un autre témoin`);
  return code.slice(0, index).split("\n").length;
};

describe("T173 (1) : fail(…) avec « false » en 4e argument", () => {
  it.each([
    ["appel optionnel « fail?.() »", `await fail?.(RAISON_QA, false, undefined, false);`, ["RAISON_QA"]],
    ["appel optionnel sur un objet « run?.fail() »", `await run?.fail(RAISON_QA, false, undefined, false);`, ["RAISON_QA"]],
    ["« fail!() » et « false! »", `await fail!(RAISON_QA, false, undefined, false!);`, ["RAISON_QA"]],
    ["argument de type « fail<void>() »", `await fail<void>(RAISON_QA, false, undefined, false);`, ["RAISON_QA"]],
    ["commentaires entre les arguments", `await fail(RAISON_QA, /* incertain */ false, undefined, /* sans alerte */ false);`, ["RAISON_QA"]],
    ["dans une fonction fléchée passée à then()", `x;\np.then(() => fail(RAISON_QA, false, undefined, false));`, ["RAISON_QA"]],
    ["dans Promise.all", `await Promise.all([fail(RAISON_QA, false, undefined, false)]);`, ["RAISON_QA"]],
    ["sous « satisfies » et « as » imbriqués", `await fail(RAISON_QA, false, undefined, ((false as boolean) satisfies boolean));`, ["RAISON_QA"]],
    // Faux positif prudent (point 4 de T124) : un autre `fail` à 4 arguments compte aussi.
    ["autre fonction nommée fail, sans rapport (prudent)", `assert.fail(RAISON_QA, attendu, "!=", false);`, ["RAISON_QA"]],
    ["raison sous enveloppe (prudent : pas une constante simple)", `await fail((PUBLISH_CLIENT_INACTIVE), false, undefined, false);`, ["ligne 1"]],
  ])("vu : %s", (_case, code, expected) => {
    expect(control.unknownStops(code)).toEqual(expected);
  });

  it.each([
    ["aucun argument", `await fail();`],
    ["une seule raison", `await fail(RAISON_QA);`],
    ["4e argument « undefined » (alerte par défaut)", `await fail(RAISON_QA, false, undefined, undefined);`],
    ["« false » en 5e argument seulement", `await fail(RAISON_QA, false, undefined, true, false);`],
    ["autres noms de fonction", `await failFast(RAISON_QA, false, undefined, false);\nawait onFail(RAISON_QA, false, undefined, false);\nawait fails.run(RAISON_QA, false, undefined, false);`],
    ["déclaration de fail (paramètres)", `function fail(m: string, u = false, i?: string, alert = true) {}\nconst r = { fail(m: string, u: boolean, i: string, alert?: boolean) {} };`],
    ["dans un commentaire ou un texte", `// await fail(RAISON_QA, false, undefined, false);\nconst t = "fail(RAISON_QA, false, undefined, false)";`],
  ])("ignoré : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code)).toEqual([]);
  });

  it("deux arrêts identiques sur la même ligne sont comptés deux fois", () => {
    const files = memory({
      [ENTRY]: `x;\nawait fail(RAISON_QA, false, undefined, false); await fail(RAISON_QA, false, undefined, false);\nconst o = { message: RAISON_QA, alert: false }; await fail(RAISON_QA, false, undefined, false);`,
    });
    expect(control.unknownStopsIn([ENTRY], files)).toEqual([
      `${ENTRY}:2 : RAISON_QA`,
      `${ENTRY}:2 : RAISON_QA`,
      `${ENTRY}:3 : RAISON_QA`,
      `${ENTRY}:3 : RAISON_QA`,
    ]);
  });

  it("numéro de ligne juste avec des fins de ligne Windows (CRLF)", () => {
    const files = memory({ [ENTRY]: `x;\r\n\r\nawait fail(RAISON_QA, false, undefined, false);\r\n` });
    expect(control.unknownStopsIn([ENTRY], files)).toEqual([`${ENTRY}:3 : RAISON_QA`]);
  });

  describe("le vrai runner.ts, modifié en mémoire", () => {
    const runner = "src/worker/jobs/runner.ts";

    it("un « false » ajouté en 4e argument de l'erreur interne est vu, avec sa constante et sa ligne", () => {
      const call = "fail(INTERNAL_ERROR_FINAL, uncertain, errorMessage(error))";
      const files = diskWithChange(runner, (code) => code.replace(call, "fail(INTERNAL_ERROR_FINAL, uncertain, errorMessage(error), false)"));
      const line = lineOfText(readFileSync(runner, "utf8"), call);
      expect(control.unknownStopsIn(control.workerModules(ENTRY, files), files)).toEqual([`${runner}:${line} : INTERNAL_ERROR_FINAL`]);
    });

    it("le « true » de l'erreur Xibo remplacé par « false » est vu (raison qui n'est pas une constante)", () => {
      const call = "fail((error as Error).message, uncertain, undefined, true,";
      const files = diskWithChange(runner, (code) => code.replace(call, "fail((error as Error).message, uncertain, undefined, false,"));
      const line = lineOfText(readFileSync(runner, "utf8"), call);
      expect(control.unknownStopsIn(control.workerModules(ENTRY, files), files)).toEqual([`${runner}:${line} : raison qui n'est pas une constante`]);
    });

    it("un arrêt connu (PUBLISH_CLIENT_INACTIVE) par fail(…, false) n'est pas signalé", () => {
      const call = "fail(INTERNAL_ERROR_FINAL, uncertain, errorMessage(error))";
      const files = diskWithChange(runner, (code) => code.replace(call, "fail(PUBLISH_CLIENT_INACTIVE, uncertain, errorMessage(error), false)"));
      const modules = control.workerModules(ENTRY, files);
      expect(modules.flatMap((file) => control.stopsWithoutAlert(files.read(file), file))).toContain("PUBLISH_CLIENT_INACTIVE");
      expect(control.unknownStopsIn(modules, files)).toEqual([]);
    });

    it("aujourd'hui, aucun fail(…, false) dans les modules lus (seul l'arrêt « client désactivé » de publish.ts)", () => {
      expect(realModules.flatMap((file) => control.stopsWithoutAlert(control.disk.read(file), file))).toEqual(["PUBLISH_CLIENT_INACTIVE"]);
    });
  });
});

describe("T173 (2) : require() et chargements à chemin non littéral", () => {
  const withModule = (code: string, extra: Record<string, string> = {}) =>
    memory({ [ENTRY]: `const a = require("./a");`, "src/worker/jobs/a.ts": code, ...extra });

  it.each([
    ["require() d'un gabarit avec substitution", "x;\nconst m = require(`./${nom}`);", "src/worker/jobs/a.ts:2 : require()"],
    ["require() d'une concaténation", `x;\nconst m = require("./" + nom);`, "src/worker/jobs/a.ts:2 : require()"],
    ["require() optionnel d'une variable", `x;\nconst m = require?.(chemin);`, "src/worker/jobs/a.ts:2 : require()"],
    ["require() d'un étalement", `x;\nconst m = require(...chemins);`, "src/worker/jobs/a.ts:2 : require()"],
    ["import() sur plusieurs lignes (ligne du début)", `x;\n\nconst m = await import(\n  chemin\n);`, "src/worker/jobs/a.ts:3 : import()"],
    ["import() d'un chemin converti (« as string »)", `const m = await import("./b" as string);`, "src/worker/jobs/a.ts:1 : import()"],
  ])("échoue avec fichier et ligne : %s", (_case, code, message) => {
    expect(() => control.workerModules(ENTRY, withModule(code))).toThrow(`${message} avec un chemin qui n'est pas écrit en toutes lettres`);
  });

  it("un chargement à chemin non littéral dans un module atteint par require() est vu (de proche en proche)", () => {
    const files = memory({
      [ENTRY]: `import egal = require("./egal");`,
      "src/worker/jobs/egal.ts": `const p = require("../profond");`,
      "src/worker/profond.ts": `x;\nconst m = await import(chemin);`,
    });
    expect(() => control.workerModules(ENTRY, files)).toThrow("src/worker/profond.ts:2 : import()");
  });

  it("ne lit pas un chargement à chemin non littéral hors des modules lus (src/server, fichier de test, module non importé)", () => {
    const files = memory({
      [ENTRY]: [`const s = require("@/server/outil");`, `const t = require("./outil.test");`, `import u = require("../../server/autre");`].join("\n"),
      "src/server/outil.ts": `const m = require(chemin);`,
      "src/server/autre.ts": `const m = await import(chemin);`,
      "src/worker/jobs/outil.test.ts": `const m = require(chemin);`,
      "src/worker/jobs/seul.ts": `const m = require(chemin);`,
    });
    expect(control.workerModules(ENTRY, files)).toEqual([ENTRY]);
  });

  it("ignore require/import() dans un commentaire ou un texte, et require.resolve()", () => {
    const code = `// const m = require(chemin);\nconst t = "await import(chemin)";\nconst p = require.resolve("./" + nom);`;
    expect(control.workerModules(ENTRY, withModule(code))).toEqual(["src/worker/jobs/a.ts", ENTRY]);
  });

  it("require() d'un module local introuvable fait échouer le test", () => {
    expect(() => control.workerModules(ENTRY, memory({ [ENTRY]: `const d = require("./disparu");` }))).toThrow(/disparu/);
  });

  it("require() suit @/worker/… vers un index.tsx, sans boucle sur un cycle, et voit ses arrêts", () => {
    const files = memory({
      [ENTRY]: `const o = require("@/worker/outils");`,
      "src/worker/outils/index.tsx": `const p = require("../jobs/publish");\nexport const V = () => <p />;\nawait fail(RAISON_QA, false, undefined, false);`,
    });
    const read = control.workerModules(ENTRY, files);
    expect(read).toEqual([ENTRY, "src/worker/outils/index.tsx"]);
    expect(control.unknownStopsIn(read, files)).toEqual(["src/worker/outils/index.tsx:3 : RAISON_QA"]);
  });
});

describe("T173 (3) : clé ou accès en gabarit", () => {
  it.each([
    ["affectation « ??= »", "outcome[`alert`] ??= false;", ["ligne 1"]],
    ["Object.assign", "Object.assign(outcome, { [`alert`]: false });", ["ligne 1"]],
    ["objet sous « as »", "return ({ status: \"failed\", message: RAISON_QA, [`alert`]: false }) as JobOutcome;", ["ligne 1"]],
    ["déstructuration de tableau", "[outcome[`alert`]] = [false];", ["ligne 1"]],
    ["sous « ! » sur plusieurs lignes", "x;\n(outcome[\n  `alert`\n]!) = false;", ["ligne 3"]],
    ["gabarit avec substitution qui contient « alert » (prudent)", "return { [`${\"alert\"}`]: false };", ["ligne 1"]],
  ])("vu : %s", (_case, code, expected) => {
    expect(control.unknownStops(code)).toEqual(expected);
  });

  it.each([
    ["lecture avec « ?. »", "const a = outcome?.[`alert`];"],
    ["delete", "delete outcome[`alert`];"],
    ["condition", "if (!outcome[`alert`]) send(outcome[`alert`]);"],
    ["comparaison", "const send = outcome[`alert`] !== false;"],
  ])("ignoré : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code)).toEqual([]);
  });
});

describe("T173 (5) : toujours « fichier:ligne : … »", () => {
  it("chaque forme d'arrêt (objet, affectation, gabarit, fail) donne le fichier et la ligne", () => {
    const file = "src/worker/jobs/formes.ts";
    const files = memory({
      [ENTRY]: `import { f } from "./formes";`,
      [file]: [
        `const a = { status: "failed", message: RAISON_QA, alert: false };`,
        `outcome.alert = false;`,
        "outcome[`alert`] = false;",
        `await fail(RAISON_QA, false, undefined, false);`,
        `await fail("Arrêt.", false, undefined, false);`,
        `const b = { status: "failed", message: RAISON_QA, alert: false };`,
      ].join("\n"),
    });
    const found = control.unknownStopsIn(control.workerModules(ENTRY, files), files);
    expect(found).toEqual([
      `${file}:1 : RAISON_QA`,
      `${file}:2 : raison qui n'est pas une constante`,
      `${file}:3 : raison qui n'est pas une constante`,
      `${file}:4 : RAISON_QA`,
      `${file}:5 : raison qui n'est pas une constante`,
      `${file}:6 : RAISON_QA`,
    ]);
    expect(new Set(found.filter((stop) => stop.endsWith("RAISON_QA"))).size).toBe(3);
  });
});

describe("T173 (6) : garde-fou des fichiers nommés dans docs/decisions.md (T124)", () => {
  const decisions = readFileSync("docs/decisions.md", "utf8");
  const LIST = /Elle contient notamment (`[\w.-]+`(, )?)+/;
  const docDisk = (doc: string): Files => ({
    read: (path) => (path === "docs/decisions.md" ? doc : readFileSync(path, "utf8")),
    exists: (path) => existsSync(path),
  });
  const run = (doc: string, modules = realModules) => () => guard(docDisk(doc), modules, posix, expect);

  it("la vraie décision passe, et sa liste est bien celle du garde-fou", () => {
    expect(decisions).toMatch(LIST);
    expect(run(decisions)).not.toThrow();
  });

  it("échoue si un fichier nommé n'est plus lu (fichier ajouté à la phrase, ou disparu de la liste lue)", () => {
    expect(run(decisions.replace("Elle contient notamment ", "Elle contient notamment `disparu.ts`, "))).toThrow(/disparu\.ts n'est plus lu/);
    expect(run(decisions, realModules.filter((file) => !file.endsWith("/queues.ts")))).toThrow(/queues\.ts n'est plus lu/);
  });

  it("échoue si la phrase disparaît (entrée T124, puce « Fichiers lus », mot « notamment » ou liste vide)", () => {
    expect(run(decisions.replace("## 2026-12-26 — T124", "## 2026-12-26 — T999"))).toThrow(/introuvable/);
    expect(run(decisions.replace("- **Fichiers lus**", "- **Modules lus**"))).toThrow(/introuvable/);
    expect(run(decisions.replaceAll("notamment", "par exemple"))).toThrow(/plus aucun fichier nommé/);
    expect(run(decisions.replace(LIST, "Elle contient notamment "))).toThrow(/plus aucun fichier nommé/);
  });
});
