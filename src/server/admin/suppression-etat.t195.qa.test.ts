// T195 (QA) : fige ce que dit le commentaire de `AdminUnassignedScreen`
// (src/server/admin/overview.ts) sur l'état « deletion » d'un écran sans client
// de la vue d'ensemble. En particulier le cas cité par T195 : la dernière tâche
// de suppression est « réussie » alors que l'écran est encore marqué à
// supprimer → « failed » (à relancer), jamais « active » ni null.
// Base PGlite, garde réelle (`createDataAccess`), aucun appel à Xibo.
// Aucune date fixe (règle T38) : tout est calculé depuis maintenant.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { jobs, screens } from "@/server/db/schema";
import { loadAdminOverview } from "./overview";

type Status = "pending" | "running" | "waiting" | "succeeded" | "failed";
type Spec = { deleting: boolean; jobs: { status: Status; error?: string }[] };

/** Écrans sans client : nom → marque et tâches de suppression (de la plus ancienne à la plus récente). */
const SPEC: Record<string, Spec> = {
  "TV réussie mais marquée": { deleting: true, jobs: [{ status: "succeeded" }] },
  "TV relancée puis réussie": { deleting: true, jobs: [{ status: "failed", error: "Xibo est injoignable." }, { status: "pending" }, { status: "succeeded" }] },
  "TV réussie puis relancée": { deleting: true, jobs: [{ status: "succeeded" }, { status: "pending" }] },
  "TV remplacée": { deleting: true, jobs: [{ status: "failed", error: JOB_REPLACED_BY_ASSIGNMENT }] },
  "TV normale avec ancienne réussite": { deleting: false, jobs: [{ status: "succeeded" }] },
};
const EXPECTED: Record<string, "active" | "failed" | null> = {
  "TV réussie mais marquée": "failed",
  "TV relancée puis réussie": "failed",
  "TV réussie puis relancée": "active",
  "TV remplacée": "failed",
  "TV normale avec ancienne réussite": null,
};

let f: AuthFixture;
let data: DataAccess;
let admin: AccessContext;
beforeAll(async () => {
  f = await createAuthFixture();
  data = createDataAccess(f.handle.db);
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
});
afterAll(async () => {
  await f.close();
});

const ids = new Map<string, string>();
beforeEach(async () => {
  const db = f.handle.db;
  await db.delete(jobs);
  await db.delete(screens);
  ids.clear();
  let display = 700;
  let order = 0;
  const base = Date.now() - 3_600_000;
  for (const [name, spec] of Object.entries(SPEC)) {
    const [row] = await db
      .insert(screens)
      .values({ clientId: null, name, xiboDisplayId: ++display, deletingAt: spec.deleting ? new Date(base) : null })
      .returning();
    ids.set(name, row!.id);
    for (const { status, error } of spec.jobs) {
      await db.insert(jobs).values({
        type: "delete_screen",
        clientId: null,
        status,
        payload: { screenId: row!.id },
        // createdAt distincts : l'ordre « dernière tâche » ne dépend pas du hasard.
        createdAt: new Date(base + ++order * 1000),
        error: error ?? null,
        finishedAt: status === "succeeded" || status === "failed" ? new Date(base + order * 1000 + 500) : null,
      });
    }
  }
});

describe("T195 QA : état de suppression d'un écran sans client (vue d'ensemble)", () => {
  it("dernière tâche de suppression réussie alors que l'écran est encore marqué : « failed » ; écran non marqué : null", async () => {
    const overview = await loadAdminOverview(admin, new Date(), { data });
    expect(Object.fromEntries(overview.unassigned.map((s) => [s.name, s.deletion]))).toEqual(EXPECTED);
  });

  it("seule la DERNIÈRE tâche compte : une réussite plus ancienne n'empêche pas « active », une réussite plus récente donne « failed »", async () => {
    const overview = await loadAdminOverview(admin, new Date(), { data });
    const byName = new Map(overview.unassigned.map((s) => [s.name, s]));
    expect(byName.get("TV réussie puis relancée")!.deletion).toBe("active");
    expect(byName.get("TV relancée puis réussie")!.deletion).toBe("failed");
    // Chaque ligne garde son propre écran (aucun mélange d'identifiants).
    for (const [name, id] of ids) expect(byName.get(name)!.id, name).toBe(id);
  });

  it("les tâches d'un AUTRE écran ne changent pas l'état d'un écran marqué sans tâche (« failed »)", async () => {
    const db = f.handle.db;
    const [lonely] = await db
      .insert(screens)
      .values({ clientId: null, name: "TV marquée sans tâche", xiboDisplayId: 799, deletingAt: new Date(Date.now() - 60_000) })
      .returning();
    await db.insert(jobs).values({
      type: "delete_screen",
      clientId: null,
      status: "pending",
      payload: { screenId: ids.get("TV normale avec ancienne réussite")! },
      createdAt: new Date(),
    });
    const overview = await loadAdminOverview(admin, new Date(), { data });
    const byName = new Map(overview.unassigned.map((s) => [s.name, s.deletion]));
    expect(byName.get("TV marquée sans tâche")).toBe("failed");
    expect(lonely!.id).not.toBe(ids.get("TV normale avec ancienne réussite"));
    // L'écran non marqué reste normal même avec une tâche « à faire » qui le cite.
    expect(byName.get("TV normale avec ancienne réussite")).toBeNull();
  });
});
