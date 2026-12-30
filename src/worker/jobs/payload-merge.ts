// T174 : marque de la tâche en cours qui s'AJOUTE à une valeur JSON (tableau des
// layouts créés, objet des attentes de conversion). Elle est écrite en entier par
// `run.writePayloadKey` (bail vérifié, T125) : la nouvelle valeur est calculée ici,
// à partir de la valeur connue de la tâche, au lieu d'une fusion faite par la base.
import type { JobRun } from "./runner";

/**
 * Dernière valeur écrite par ce worker pour chaque clé fusionnée, par tâche prise
 * (`run.job` : un nouvel objet à chaque prise, donc rien ne passe d'une prise à l'autre).
 * `run.job.payload` n'est jamais modifié : ce que le reste du code y lit pendant le
 * passage (`createdLayoutIds`, `conversionWaitActive`…) ne change pas.
 */
const written = new WeakMap<JobRun["job"], Map<string, unknown>>();

/**
 * Écrit `key` = `merge(valeur connue)` sous bail. Valeur connue : la dernière écrite
 * par ce passage, sinon celle du payload pris avec la tâche. Seul le worker qui
 * détient le bail écrit ces clés : bail détenu, c'est la valeur en base (deux ajouts
 * de suite dans le même passage gardent donc les deux). Bail perdu :
 * `JobLeaseLostError` (rien n'est écrit, la tâche s'arrête).
 */
export async function writeMergedPayloadKey(run: JobRun, key: string, merge: (current: unknown) => unknown): Promise<void> {
  let known = written.get(run.job);
  if (!known) {
    known = new Map();
    written.set(run.job, known);
  }
  const next = merge(known.has(key) ? known.get(key) : run.job.payload[key]);
  // Rangée avant l'écriture : deux appels lancés ensemble s'enchaînent aussi (même file d'écriture).
  known.set(key, next);
  await run.writePayloadKey(key, next);
}

/** Objet JSON simple (ni tableau, ni `null`). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
