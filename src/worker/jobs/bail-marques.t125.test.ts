// T125 — garde-fou : dans `src/worker/jobs/` (hors `runner.ts` et fichiers de
// test), aucune mise à jour de `jobs` ne se contente de `status = 'running'`
// pour écrire dans la tâche en cours : elle passe par `run.writePayloadKey`, qui
// vérifie le bail (voir docs/decisions.md, T125).
// T174 : ni de la seule condition « identifiant de la tâche en cours »
// (`eq(jobs.id, run.job.id)`, `c.run.job.id`, `job.id`). Les mises à jour
// d'AUTRES tâches (par type + client, `forgetSentContent`) restent permises.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = path.dirname(fileURLToPath(import.meta.url));

const UPDATE_JOBS = /\.update\(\s*jobs\s*\)/g;
const RUNNING_ONLY = /eq\(\s*jobs\.status\s*,\s*["'`]running["'`]\s*\)|\$\{\s*jobs\.status\s*\}\s*=\s*'running'/;
/** T174 : identifiant de la tâche en cours (`job.id`, `run.job.id`, `c.run.job.id`…), dans les deux sens et en SQL. */
const CURRENT_JOB_ID =
  /eq\(\s*jobs\.id\s*,\s*(?:[\w$]+\.)*job\.id\s*\)|eq\(\s*(?:[\w$]+\.)*job\.id\s*,\s*jobs\.id\s*\)|\$\{\s*jobs\.id\s*\}\s*=\s*\$\{\s*(?:[\w$]+\.)*job\.id\s*\}/;

/**
 * Lignes (à partir de 1) des mises à jour de `jobs` conditionnées par
 * `status = 'running'` ou par l'identifiant de la tâche en cours (T174) ; une
 * seule ligne par mise à jour (la première condition trouvée).
 */
function unguardedJobUpdates(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(UPDATE_JOBS)) {
    const start = match.index;
    const end = source.indexOf(";", start);
    const statement = source.slice(start, end === -1 ? undefined : end);
    const found = [RUNNING_ONLY.exec(statement), CURRENT_JOB_ID.exec(statement)]
      .filter((m): m is RegExpExecArray => m !== null)
      .sort((a, b) => a.index - b.index)[0];
    if (!found) continue;
    lines.push(source.slice(0, start + found.index).split("\n").length);
  }
  return lines;
}

function jobFiles(dir = DIR): string[] {
  return readdirSync(dir)
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && f !== "runner.ts")
    .sort();
}

/** Écritures refusées des fichiers de `dir` (T174 : dossier changeable pour l'essai sur un faux fichier). */
function problemsIn(dir = DIR): string[] {
  return jobFiles(dir).flatMap((file) =>
    unguardedJobUpdates(readFileSync(path.join(dir, file), "utf8")).map(
      (line) => `src/worker/jobs/${file} : ligne ${line} (passer par run.writePayloadKey)`,
    ),
  );
}

describe("T125 — marques d'une tâche : toujours par l'aide du runner (bail vérifié)", () => {
  it("aucun fichier de src/worker/jobs/ (hors runner.ts) ne met à jour jobs avec la seule condition « running » ou l'identifiant de la tâche en cours", () => {
    expect(problemsIn()).toEqual([]);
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
  it("T174 : les cinq autres marques passent aussi par l'aide (express, campagne, attente de conversion, layouts créés)", () => {
    const files = jobFiles();
    expect(files).toEqual(
      expect.arrayContaining(["campaign.ts", "express.ts", "fullscreen-content.ts", "media-ready.ts", "payload-merge.ts", "prepare-screen.ts"]),
    );
    const read = (file: string) => readFileSync(path.join(DIR, file), "utf8");
    const calls = (file: string) => read(file).match(/run\.writePayloadKey\(/g)?.length ?? 0;
    // saveAiring ; noteEventMaybe, forgetEventMaybe ; fusion commune (rememberCreatedLayout, recordWaitStart).
    expect(calls("campaign.ts")).toBe(1);
    expect(calls("express.ts")).toBe(2);
    expect(calls("payload-merge.ts")).toBe(1);
    for (const file of ["fullscreen-content.ts", "media-ready.ts"]) {
      expect(read(file)).toMatch(/writeMergedPayloadKey\(run, /);
      expect(read(file).match(UPDATE_JOBS)).toBeNull();
    }
    // Seule mise à jour directe de `jobs` qui reste : celle d'autres tâches (`forgetSentContent`).
    expect(files.filter((file) => read(file).match(UPDATE_JOBS) !== null)).toEqual(["prepare-screen.ts"]);
  });

  it("T174 : le contrôle reconnaît une écriture par l'identifiant de la tâche en cours et nomme la ligne", () => {
    const old = [
      "async function noteEventMaybe(c: Ctx): Promise<void> {",
      "  await c.run.deps.db",
      "    .update(jobs)",
      "    .set({ payload: sql`${jobs.payload} || jsonb_build_object(${EXPRESS_EVENT_MAYBE_KEY}::text, true)` })",
      "    .where(eq(jobs.id, c.run.job.id));",
      "}",
    ].join("\n");
    expect(unguardedJobUpdates(old)).toEqual([5]);
    expect(unguardedJobUpdates("await c.run.deps.db.update(jobs).set({ payload }).where(eq(jobs.id, c.run.job.id));")).toEqual([1]);
    expect(unguardedJobUpdates("await db.update( jobs ).set({ a: 1 }).where(eq( jobs.id , run.job.id ));")).toEqual([1]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(eq(jobs.id, job.id));")).toEqual([1]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(eq(run.job.id, jobs.id));")).toEqual([1]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(sql`${jobs.id} = ${run.job.id}`);")).toEqual([1]);
    // Les deux conditions dans la même écriture : une seule ligne, la première.
    expect(unguardedJobUpdates('await db\n  .update(jobs)\n  .set({ a: 1 })\n  .where(and(eq(jobs.id, run.job.id),\n eq(jobs.status, "running")));')).toEqual([4]);
  });

  it("T174 : le contrôle laisse passer les écritures d'autres tâches et les lectures de la tâche en cours", () => {
    // `forgetSentContent` (prepare-screen.ts) : publications du même écran, par type + client.
    const others = [
      "await run.deps.db",
      "  .update(jobs)",
      "  .set({ payload: sql`${jobs.payload} - ${PUBLISH_SENT_KEY}::text - ${PUBLISH_WAIT_KEY}::text` })",
      "  .where(",
      "    and(",
      '      eq(jobs.type, "publish"),',
      "      eq(jobs.clientId, job.clientId),",
      "      sql`${jobs.payload} ->> 'screenId' = ${c.screen.id}`,",
      '      inArray(jobs.status, ["pending", "running", "waiting"]),',
      "    ),",
      "  );",
    ].join("\n");
    expect(unguardedJobUpdates(others)).toEqual([]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(eq(jobs.id, other.id));")).toEqual([]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(eq(jobs.id, oldJob.id));")).toEqual([]);
    expect(unguardedJobUpdates("await db.select().from(jobs).where(eq(jobs.id, run.job.id));")).toEqual([]);
    expect(unguardedJobUpdates("await db.update(jobs).set({ a: 1 }).where(eq(jobs.id, id));\nawait db.select().from(jobs).where(eq(jobs.id, run.job.id));")).toEqual([]);
  });
  it("T174 : un faux fichier du dossier qui écrit par l'identifiant de la tâche en cours fait rougir le contrôle", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bail-marques-"));
    try {
      const write = (file: string, source: string) => writeFileSync(path.join(dir, file), source);
      const old = ["export async function mark(run: JobRun): Promise<void> {", "  await run.deps.db", "    .update(jobs)", "    .set({ payload: sql`${jobs.payload} || '{}'::jsonb` })", "    .where(eq(jobs.id, run.job.id));", "}"].join("\n");
      write("fake.ts", old);
      // Ignorés comme dans le vrai dossier : fichiers de test et runner.ts.
      write("fake.test.ts", old);
      write("runner.ts", old);
      write("ok.ts", "export const ok = (run: JobRun) => run.writePayloadKey(KEY, true);\n");
      expect(problemsIn(dir)).toEqual(["src/worker/jobs/fake.ts : ligne 5 (passer par run.writePayloadKey)"]);
      write("fake.ts", "export const mark = (run: JobRun) => run.writePayloadKey(KEY, true);\n");
      expect(problemsIn(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
