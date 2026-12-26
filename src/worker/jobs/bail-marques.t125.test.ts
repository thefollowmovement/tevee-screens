// T125 — garde-fou : dans `src/worker/jobs/` (hors `runner.ts` et fichiers de
// test), aucune mise à jour de `jobs` ne se contente de `status = 'running'`
// pour écrire dans la tâche en cours : elle passe par `run.writePayloadKey`, qui
// vérifie le bail (voir docs/decisions.md, T125).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = path.dirname(fileURLToPath(import.meta.url));

const UPDATE_JOBS = /\.update\(\s*jobs\s*\)/g;
const RUNNING_ONLY = /eq\(\s*jobs\.status\s*,\s*["'`]running["'`]\s*\)|\$\{\s*jobs\.status\s*\}\s*=\s*'running'/;

/** Lignes (à partir de 1) des mises à jour de `jobs` conditionnées par `status = 'running'`. */
function unguardedJobUpdates(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(UPDATE_JOBS)) {
    const start = match.index;
    const end = source.indexOf(";", start);
    const statement = source.slice(start, end === -1 ? undefined : end);
    const found = RUNNING_ONLY.exec(statement);
    if (!found) continue;
    lines.push(source.slice(0, start + found.index).split("\n").length);
  }
  return lines;
}

function jobFiles(): string[] {
  return readdirSync(DIR)
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && f !== "runner.ts")
    .sort();
}

describe("T125 — marques d'une tâche : toujours par l'aide du runner (bail vérifié)", () => {
  it("aucun fichier de src/worker/jobs/ (hors runner.ts) ne met à jour jobs avec la seule condition « running »", () => {
    const problems = jobFiles().flatMap((file) =>
      unguardedJobUpdates(readFileSync(path.join(DIR, file), "utf8")).map(
        (line) => `src/worker/jobs/${file} : ligne ${line} (passer par run.writePayloadKey)`,
      ),
    );
    expect(problems).toEqual([]);
  });

  it("les six écritures passent par run.writePayloadKey (le contrôle lit bien les bons fichiers)", () => {
    const files = jobFiles();
    expect(files).toEqual(expect.arrayContaining(["publish.ts", "reconcile.ts"]));
    const calls = (file: string) => readFileSync(path.join(DIR, file), "utf8").match(/run\.writePayloadKey\(/g)?.length ?? 0;
    // clearStaleBuildMark, saveSentMark, clearSentMark, startWait, clearWait.
    expect(calls("publish.ts")).toBe(5);
    expect(calls("reconcile.ts")).toBe(1);
  });

  it("le contrôle reconnaît l'ancienne forme et nomme la ligne", () => {
    const old = [
      "async function clearWait(run: JobRun): Promise<void> {",
      "  await run.deps.db",
      "    .update(jobs)",
      "    .set({ payload: sql`${jobs.payload} - ${PUBLISH_WAIT_KEY}::text` })",
      '    .where(and(eq(jobs.id, run.job.id), eq(jobs.status, "running")));',
      "}",
    ].join("\n");
    expect(unguardedJobUpdates(old)).toEqual([5]);
    expect(unguardedJobUpdates("await db.update( jobs ).set({ a: 1 }).where(eq( jobs.status , 'running' ));")).toEqual([1]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(sql`${jobs.status} = 'running'`);")).toEqual([1]);
  });

  it("le contrôle laisse passer les lectures et les écritures d'autres tâches", () => {
    expect(unguardedJobUpdates('await db.select().from(jobs).where(eq(jobs.status, "running"));')).toEqual([]);
    expect(unguardedJobUpdates("await run.writePayloadKey(PUBLISH_WAIT_KEY, undefined);")).toEqual([]);
    expect(
      unguardedJobUpdates('await db.update(jobs).set({ a: 1 }).where(inArray(jobs.status, ["pending", "running", "waiting"]));'),
    ).toEqual([]);
    // Une lecture « running » après la fin de l'écriture ne lui est pas attribuée.
    expect(unguardedJobUpdates('await db.update(jobs).set({ a: 1 }).where(eq(jobs.id, id));\nawait db.select().from(jobs).where(eq(jobs.status, "running"));')).toEqual([]);
  });
});
