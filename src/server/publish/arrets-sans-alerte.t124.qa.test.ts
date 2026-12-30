// T124 (QA) : cas limites du contrôle « arrêt de publication sans alerte »
// (`arrets-sans-alerte.t61.test.ts`). Les fonctions du test du développeur ne sont pas
// exportées : elles sont reprises de son fichier (texte compris entre l'import de
// `./state` et la lecture du disque), compilées et exécutées ici, sans copie.
// Aucun fichier du dépôt n'est modifié : les ajouts se font sur un dépôt en mémoire,
// qui reprend le vrai contenu des modules du worker.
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
  stopsWithoutAlert(code: string): string[];
  unknownStops(code: string): string[];
  unknownStopsIn(modules: string[], files: Files): string[];
}

const SOURCE = readFileSync("src/server/publish/arrets-sans-alerte.t61.test.ts", "utf8");
const START = 'import * as state from "./state";';
const END = "const modules = workerModules(ENTRY, disk);";

function loadControl(): Control {
  const start = SOURCE.indexOf(START);
  const end = SOURCE.indexOf(END);
  if (start < 0 || end < 0) throw new Error("arrets-sans-alerte.t61.test.ts a changé de forme : reprendre l'extraction de ce test QA");
  const body = SOURCE.slice(SOURCE.indexOf("\n", start) + 1, end);
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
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

const control = loadControl();
const { ENTRY } = control;
const STOP = `export const qaStop = { status: "failed", message: "Arrêt QA.", alert: false };`;

/** Le vrai dépôt, avec `extra` ajouté à la fin de certains fichiers (en mémoire seulement). */
const diskWith = (extra: Record<string, string>): Files => ({
  read: (path) => (path in extra ? `${readFileSync(path, "utf8")}\n${extra[path]}\n` : readFileSync(path, "utf8")),
  exists: (path) => existsSync(path),
});

/** Ligne (1…) de la première ligne de `files.read(path)` qui contient `needle`. */
const lineOf = (files: Files, path: string, needle: string) => files.read(path).split("\n").findIndex((l) => l.includes(needle)) + 1;

const memory = (tree: Record<string, string>): Files => ({
  read: (path) => {
    if (!(path in tree)) throw new Error(`lecture inattendue : ${path}`);
    return tree[path];
  },
  exists: (path) => path in tree,
});

describe("le vrai code du worker", () => {
  const modules = control.workerModules(ENTRY, control.disk);

  it("lit les modules que la publication utilise, directement ou de proche en proche", () => {
    for (const file of [
      ENTRY,
      "src/worker/jobs/runner.ts",
      "src/worker/jobs/video-loop.ts",
      "src/worker/jobs/published-list.ts",
      "src/worker/jobs/client-active.ts",
      "src/worker/jobs/screen-guard.ts",
      "src/worker/alerts.ts", // publish → runner → ../alerts
      "src/worker/heartbeat.ts", // publish → runner → ../alerts → ./heartbeat
      "src/worker/config.ts", // publish → runner → ../deps → import type ./config
      "src/worker/log-text.ts",
    ]) {
      expect(modules, file).toContain(file);
    }
    expect(modules.some((file) => file.startsWith("src/server/")), "src/server ne doit pas être lu").toBe(false);
  });

  it("aucun faux arrêt aujourd'hui : seul l'arrêt « client désactivé » de publish.ts est trouvé", () => {
    expect(modules.flatMap((file) => control.stopsWithoutAlert(control.disk.read(file)).map((stop) => `${file} : ${stop}`))).toEqual([
      `${ENTRY} : PUBLISH_CLIENT_INACTIVE`,
    ]);
    expect(control.unknownStopsIn(modules, control.disk)).toEqual([]);
  });

  it.each([
    "src/worker/jobs/runner.ts",
    "src/worker/jobs/video-loop.ts",
    "src/worker/jobs/published-list.ts",
    "src/worker/jobs/client-active.ts",
    "src/worker/jobs/screen-guard.ts",
    "src/worker/heartbeat.ts",
    "src/worker/config.ts",
  ])("un arrêt inconnu ajouté à %s est vu, avec le fichier et la ligne", (file) => {
    const files = diskWith({ [file]: STOP });
    expect(control.unknownStopsIn(control.workerModules(ENTRY, files), files)).toEqual([
      `${file}:${lineOf(files, file, "qaStop")} : raison qui n'est pas une constante`,
    ]);
  });

  it("les formes d'arrêt ajoutées dans plusieurs modules à la fois sont toutes vues", () => {
    const extra = {
      "src/worker/jobs/runner.ts": `const qaAssign = (outcome: { alert?: boolean }) => { outcome.alert = false; };`,
      "src/worker/jobs/video-loop.ts": `const qaArrow = () => ({ status: "failed", message: RAISON_QA, alert: false });`,
      "src/worker/jobs/published-list.ts": `const qaNot = { status: "failed", message: RAISON_QA, alert: !true };\nconst qaCond = { status: "failed", message: RAISON_QA, alert: retry ? undefined : false };`,
      "src/worker/jobs/client-active.ts": `const qaMerge = (o: object) => Object.assign(o, { ["alert"]: false });`,
      "src/worker/log-text.ts": `const qaKey = (o: Record<string, boolean>) => { o["alert"] = false; };`,
    };
    const files = diskWith(extra);
    const found = control.unknownStopsIn(control.workerModules(ENTRY, files), files);
    expect(found).toEqual([
      `src/worker/jobs/client-active.ts:${lineOf(files, "src/worker/jobs/client-active.ts", "qaMerge")} : raison qui n'est pas une constante`,
      `src/worker/jobs/published-list.ts:${lineOf(files, "src/worker/jobs/published-list.ts", "qaNot")} : RAISON_QA`,
      `src/worker/jobs/published-list.ts:${lineOf(files, "src/worker/jobs/published-list.ts", "qaCond")} : RAISON_QA`,
      `src/worker/jobs/runner.ts:${lineOf(files, "src/worker/jobs/runner.ts", "qaAssign")} : raison qui n'est pas une constante`,
      `src/worker/jobs/video-loop.ts:${lineOf(files, "src/worker/jobs/video-loop.ts", "qaArrow")} : RAISON_QA`,
      `src/worker/log-text.ts:${lineOf(files, "src/worker/log-text.ts", "qaKey")} : raison qui n'est pas une constante`,
    ]);
  });

  it("un arrêt connu ajouté dans un module importé n'est pas signalé", () => {
    const file = "src/worker/jobs/runner.ts";
    const files = diskWith({ [file]: `const qaKnown = { status: "failed", message: PUBLISH_CLIENT_INACTIVE, alert: false };` });
    const modules = control.workerModules(ENTRY, files);
    expect(modules.flatMap((f) => control.stopsWithoutAlert(files.read(f)))).toContain("PUBLISH_CLIENT_INACTIVE");
    expect(control.unknownStopsIn(modules, files)).toEqual([]);
  });

  it("un module que publish.ts n'importe pas n'est pas lu (src/worker/loop.ts, src/server/…)", () => {
    const files = diskWith({ "src/worker/loop.ts": STOP, "src/server/publish/state.ts": STOP });
    const modules = control.workerModules(ENTRY, files);
    expect(modules).not.toContain("src/worker/loop.ts");
    expect(control.unknownStopsIn(modules, files)).toEqual([]);
  });
});

describe("formes d'arrêt sans alerte", () => {
  it.each([
    ["raccourci d'une constante « false »", `const alert = false;\nreturn { status: "failed", message: RAISON_QA, alert };`, ["ligne 1", "RAISON_QA"]],
    ["valeur conditionnelle", `return { status: "failed", message: RAISON_QA, alert: retry ? true : false };`, ["RAISON_QA"]],
    ["clé calculée « alert »", `return { status: "failed", message: RAISON_QA, ["alert"]: false };`, ["ligne 1"]],
    ["clé dans une variable", `const key = "alert";\nreturn { [key]: false };`, ["ligne 1"]],
    ["Object.assign", `Object.assign(outcome, { alert: false });`, ["ligne 1"]],
    ["Object.defineProperty", `Object.defineProperty(outcome, "alert", { value: false });`, ["ligne 1"]],
    ["Reflect.set", `Reflect.set(outcome, "alert", false);`, ["ligne 1"]],
    ["retour d'une fonction fléchée", `const stop = () => ({ status: "failed", message: RAISON_QA, alert: false });`, ["RAISON_QA"]],
    ["étalement puis alert", `return { ...outcome, alert: false };`, ["ligne 1"]],
    ["« as const »", `return { status: "failed", message: RAISON_QA, alert: false } as const;`, ["RAISON_QA"]],
    ["« satisfies »", `return { status: "failed", message: RAISON_QA, alert: false } satisfies JobOutcome;`, ["RAISON_QA"]],
    ["variable « true » puis mise à false", `let alert = true;\nif (x) alert = false;\nreturn { message, alert };`, ["ligne 2", "ligne 3"]],
    ["variable sans valeur puis mise à false", `let alert: boolean;\nalert = false;`, ["ligne 2"]],
    ["affectation ??=", `outcome.alert ??= false;`, ["ligne 1"]],
    ["affectation &&=", `outcome.alert &&= retry;`, ["ligne 1"]],
    ["affectation sur (objet)", `(outcome).alert = false;`, ["ligne 1"]],
    ["affectation après « ! »", `outcome!.alert = false;`, ["ligne 1"]],
    ["destructuration « false » par défaut", `const { alert = false } = options;`, ["ligne 1"]],
    ["paramètre typé « false » par défaut", `function stop(message: string, alert: boolean = false) {}`, ["ligne 1"]],
    ["accesseur", `const o = { get alert() { return false; } };`, ["ligne 1"]],
    ["champ de classe", `class Stop { alert = false; }`, ["ligne 1"]],
    ["message lu sur un objet", `return { status: "failed", message: state.RAISON, alert: false };`, ["ligne 1"]],
  ])("vu : %s", (_case, code, expected) => {
    expect(control.unknownStops(code)).toEqual(expected);
  });

  it.each([
    ["lecture avec « ?. »", `const send = outcome?.alert !== false;`],
    ["destructuration sans valeur", `const { alert } = outcome;\nif (!alert) return;`],
    ["type importé", `type T = import("./runner").JobOutcome & { alert?: false };`],
    ["paramètre d'une méthode de type", `interface Run { fail(message: string, alert?: boolean): Promise<void> }`],
    ["lecture entre crochets avec « ?. »", `const a = outcome?.["alert"];`],
  ])("ignoré (pas un arrêt) : %s", (_case, code) => {
    expect(control.stopsWithoutAlert(code)).toEqual([]);
  });
});

describe("résolution des imports", () => {
  it("suit export *, import sans nom, import() en gabarit, retour par ../../worker et index.ts de @/worker", () => {
    const files = memory({
      [ENTRY]: [
        `export * from "./etoile";`,
        `import "./effet";`,
        "const m = await import(`./dynamique`);",
        `import { r } from "../../worker/retour";`,
        `import { d } from "@/worker/dossier";`,
      ].join("\n"),
      "src/worker/jobs/etoile.ts": `import { e } from "./publish";`,
      "src/worker/jobs/effet.ts": "",
      "src/worker/jobs/dynamique.ts": "",
      "src/worker/retour.ts": "",
      "src/worker/dossier/index.ts": `import { p } from "../jobs/publish";\nimport { q } from "./profond";`,
      "src/worker/dossier/profond.ts": `outcome.alert = false;`,
    });
    expect(control.workerModules(ENTRY, files)).toEqual([
      "src/worker/dossier/index.ts",
      "src/worker/dossier/profond.ts",
      "src/worker/jobs/dynamique.ts",
      "src/worker/jobs/effet.ts",
      "src/worker/jobs/etoile.ts",
      ENTRY,
      "src/worker/retour.ts",
    ]);
    expect(control.unknownStopsIn(control.workerModules(ENTRY, files), files)).toEqual(["src/worker/dossier/profond.ts:1 : raison qui n'est pas une constante"]);
  });

  it("ne suit jamais un chemin qui sort de src/worker, même écrit depuis @/worker", () => {
    const files = memory({
      [ENTRY]: [
        `import { a } from "@/worker/../server/publish/state";`,
        `import { b } from "../../server/xibo";`,
        `import { c } from "../../../package";`,
        `import { d } from "@/workers/autre";`,
        `import { e } from "@/server/worker/faux";`,
      ].join("\n"),
    });
    expect(control.workerModules(ENTRY, files)).toEqual([ENTRY]);
  });

  it("échoue bruyamment sur un import local qu'il ne sait pas résoudre (suffixe .js)", () => {
    const files = memory({ [ENTRY]: `import { a } from "./runner.js";`, "src/worker/jobs/runner.ts": "" });
    expect(() => control.workerModules(ENTRY, files)).toThrow(/runner\.js/);
  });

  it("ne suit pas un fichier de test QA importé", () => {
    const files = memory({ [ENTRY]: `import { a } from "./outil.qa.test";`, "src/worker/jobs/outil.qa.test.ts": `outcome.alert = false;` });
    expect(control.workerModules(ENTRY, files)).toEqual([ENTRY]);
  });
});
