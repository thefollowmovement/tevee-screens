// T14g (QA) : cas limites de la lecture bornée des tâches de la médiathèque
// (`jobs.latestMediaJobs` + `listLibrary`) : gérant limité à un restaurant,
// tâche d'un client qui cite le média d'un autre, égalités de date de
// création, tâche active + tâche terminée plus récente, beaucoup de médias.
// Chaque fois : résultat identique à l'ancien calcul (toutes les tâches).
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess, type Job, type Media } from "@/server/auth";
import { jobs, media as mediaTable, restaurants, screens } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { listLibrary, mediaState, type MediaState } from "./library";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = () => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const T0 = new Date("2026-10-25T02:30:00+01:00").getTime(); // nuit du changement d'heure
const MIN = 60_000;

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", ...extra })
    .returning();
  return row!;
}

type JobSeed = {
  clientId: string;
  type: Job["type"];
  status: Job["status"];
  payload: Record<string, unknown>;
  at: number;
  error?: string | null;
  id?: string;
};
async function addJobs(seeds: JobSeed[]): Promise<void> {
  for (let i = 0; i < seeds.length; i += 200) {
    await b.handle.db.insert(jobs).values(
      seeds.slice(i, i + 200).map((s) => ({
        ...(s.id ? { id: s.id } : {}),
        clientId: s.clientId,
        type: s.type,
        status: s.status,
        payload: s.payload,
        error: s.error ?? null,
        createdAt: new Date(s.at),
        createdByRole: "client" as const,
      })),
    );
  }
}

/** Ancien calcul (avant T14g) : toutes les tâches d'envoi et de suppression du contexte. */
async function oldStates(ctx: AccessContext): Promise<Map<string, MediaState>> {
  const [rows, uploads, deletions] = await Promise.all([
    data.media.list(ctx),
    data.jobs.list(ctx, { type: "upload_media" }),
    data.jobs.list(ctx, { type: "delete_media" }),
  ]);
  const all = [...uploads, ...deletions].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
  const latest = new Map<string, Job>();
  const active = new Map<string, Job>();
  for (const job of all) {
    const id = job.payload.mediaId;
    if (typeof id !== "string") continue;
    if (!latest.has(id)) latest.set(id, job);
    if (["pending", "running", "waiting"].includes(job.status) && !active.has(id)) active.set(id, job);
  }
  return new Map(rows.map((m) => [m.id, mediaState(m, latest.get(m.id), active.get(m.id))]));
}

async function newStates(ctx: AccessContext): Promise<Map<string, MediaState>> {
  return new Map((await listLibrary(ctx, {}, deps())).map((item) => [item.id, item.state]));
}

describe("gérant limité à un restaurant (T15c1) : même périmètre qu'avant", () => {
  it("médiathèque partagée par le client, mais tâches liées à un écran d'un autre restaurant invisibles", async () => {
    const A = b.ids.A;
    const [montmartre] = await b.handle.db.insert(restaurants).values({ clientId: A, name: "Montmartre" }).returning();
    const [screenMontmartre] = await b.handle.db
      .insert(screens)
      .values({ clientId: A, restaurantId: montmartre!.id, name: "Salle Montmartre", xiboDisplayId: 40 })
      .returning();
    const [screenBastille] = await b.handle.db
      .insert(screens)
      .values({ clientId: A, restaurantId: b.ids.restaurantA, name: "Salle Bastille", xiboDisplayId: 41 })
      .returning();
    const gerant: AccessContext = { userId: "gerant-bastille", role: "client", clientId: A, restaurantIds: [b.ids.restaurantA] };
    const gerantVide: AccessContext = { userId: "gerant-vide", role: "client", clientId: A, restaurantIds: [] };

    const plain = await addMedia(A, "Affiche");
    const viaMontmartre = await addMedia(A, "Visuel cité par une tâche d'écran de Montmartre");
    const viaBastille = await addMedia(A, "Visuel cité par une tâche d'écran de Bastille");
    const viaScreenIds = await addMedia(A, "Visuel cité par une tâche multi-écrans");
    const mediaB = await addMedia(b.ids.B, "Média de B");
    await addJobs([
      { clientId: A, type: "upload_media", status: "failed", payload: { mediaId: plain.id }, at: T0, error: "x" },
      { clientId: A, type: "upload_media", status: "running", payload: { mediaId: plain.id }, at: T0 + MIN },
      // Tâche de média qui cite aussi un écran (payload forgé ou futur) : visible
      // seulement si l'écran est dans les restaurants du gérant.
      { clientId: A, type: "upload_media", status: "failed", payload: { mediaId: viaMontmartre.id }, at: T0, error: "y" },
      { clientId: A, type: "delete_media", status: "pending", payload: { mediaId: viaMontmartre.id, screenId: screenMontmartre!.id }, at: T0 + MIN },
      { clientId: A, type: "delete_media", status: "pending", payload: { mediaId: viaBastille.id, screenId: screenBastille!.id }, at: T0 + MIN },
      { clientId: A, type: "upload_media", status: "running", payload: { mediaId: viaScreenIds.id, screenIds: [screenBastille!.id] }, at: T0 + MIN },
      { clientId: b.ids.B, type: "upload_media", status: "running", payload: { mediaId: plain.id }, at: T0 + 2 * MIN },
      { clientId: b.ids.B, type: "upload_media", status: "running", payload: { mediaId: mediaB.id }, at: T0 + 2 * MIN },
    ]);

    for (const ctx of [gerant, gerantVide, b.ctx.a]) {
      expect(await newStates(ctx)).toEqual(await oldStates(ctx));
    }
    const seen = await newStates(gerant);
    expect([...seen.keys()].sort()).toEqual([plain.id, viaMontmartre.id, viaBastille.id, viaScreenIds.id].sort());
    expect(seen.get(plain.id)?.kind).toBe("uploading");
    // La tâche liée à un écran de Montmartre n'est pas vue : l'ancienne tâche en échec reste l'état.
    expect(seen.get(viaMontmartre.id)?.kind).toBe("upload_failed");
    expect(seen.get(viaBastille.id)?.kind).toBe("deleting");
    expect(seen.get(viaScreenIds.id)?.kind).toBe("not_sent");
    // Le compte client complet voit la tâche de Montmartre.
    expect((await newStates(b.ctx.a)).get(viaMontmartre.id)?.kind).toBe("deleting");

    const rows = await data.jobs.latestMediaJobs(gerant, [plain.id, viaMontmartre.id, viaBastille.id, viaScreenIds.id, mediaB.id]);
    expect(rows.every((j) => j.clientId === A)).toBe(true);
    expect(rows.some((j) => j.payload.screenId === screenMontmartre!.id)).toBe(false);
    expect(rows.some((j) => "screenIds" in j.payload)).toBe(false);
    // Gérant sans restaurant : la médiathèque reste visible, ses tâches aussi.
    expect((await newStates(gerantVide)).get(plain.id)?.kind).toBe("uploading");
  });
});

describe("tâche d'un client qui cite le média d'un autre client", () => {
  it("la tâche de A citant un média de B ne change jamais l'état vu par B, ni par l'admin dans l'espace de B", async () => {
    const mediaB = await addMedia(b.ids.B, "Média de B", { xiboMediaId: 3 });
    const mediaA = await addMedia(b.ids.A, "Média de A");
    await addJobs([
      { clientId: b.ids.A, type: "delete_media", status: "pending", payload: { mediaId: mediaB.id }, at: T0 + 5 * MIN },
      { clientId: b.ids.A, type: "delete_media", status: "failed", payload: { mediaId: mediaB.id }, at: T0 + 6 * MIN, error: "z" },
      { clientId: b.ids.B, type: "upload_media", status: "succeeded", payload: { mediaId: mediaB.id }, at: T0 },
    ]);
    const asB = await newStates(b.ctx.b);
    expect([...asB.keys()]).toEqual([mediaB.id]);
    expect(asB.get(mediaB.id)?.kind).toBe("ready");
    const actingB: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    expect(await newStates(actingB)).toEqual(asB);
    expect(await newStates(b.ctx.b)).toEqual(await oldStates(b.ctx.b));
    // A ne voit pas le média de B dans sa médiathèque, même si sa tâche le cite.
    const asA = await newStates(b.ctx.a);
    expect([...asA.keys()]).toEqual([mediaA.id]);
    // La méthode de garde ne renvoie rien de B à A, même en demandant l'identifiant.
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, [mediaB.id]);
    expect(rows.every((j) => j.clientId === b.ids.A)).toBe(true);
    const rowsB = await data.jobs.latestMediaJobs(b.ctx.b, [mediaB.id]);
    expect(rowsB.map((j) => j.clientId)).toEqual([b.ids.B]);
    // Admin global : depuis T14i, une tâche n'est associée qu'au média de son
    // client (regroupement par (client, média)) : l'admin voit le média de B
    // « Prêt », comme B. Avant T14i, ce test attendait l'ancien calcul, où la
    // tâche active forgée de A faisait afficher « en cours de suppression ».
    expect(await newStates(b.ctx.admin)).toEqual(new Map([[mediaB.id, { kind: "ready" }], [mediaA.id, { kind: "not_sent" }]]));
    expect((await oldStates(b.ctx.admin)).get(mediaB.id)?.kind).toBe("deleting");
  });
});

describe("ordre des tâches : égalités et tâche active plus ancienne", () => {
  it("tâche active + tâche terminée plus récente, pour chaque combinaison de types et d'états : identique à l'ancien calcul", async () => {
    const A = b.ids.A;
    const types: Job["type"][] = ["upload_media", "delete_media"];
    const actives: Job["status"][] = ["pending", "running", "waiting"];
    const finals: Job["status"][] = ["succeeded", "failed"];
    const seeds: JobSeed[] = [];
    let n = 0;
    for (const t1 of types)
      for (const s1 of actives)
        for (const t2 of types)
          for (const s2 of finals)
            for (const deleting of [false, true])
              for (const xibo of [false, true]) {
                const m = await addMedia(A, `combo-${n++}`, {
                  ...(deleting ? { deletingAt: new Date(T0) } : {}),
                  ...(xibo ? { xiboMediaId: n } : {}),
                });
                seeds.push(
                  { clientId: A, type: t1, status: s1, payload: { mediaId: m.id }, at: T0 },
                  { clientId: A, type: t2, status: s2, payload: { mediaId: m.id }, at: T0 + MIN, error: s2 === "failed" ? "Xibo est en erreur (code 500)." : null },
                  // Plus ancienne encore : une tâche terminée de l'autre type.
                  { clientId: A, type: t2 === "upload_media" ? "delete_media" : "upload_media", status: "failed", payload: { mediaId: m.id }, at: T0 - MIN, error: "ancienne" },
                );
              }
    await addJobs(seeds);
    expect(await newStates(b.ctx.a)).toEqual(await oldStates(b.ctx.a));
  });

  it("dates de création identiques (même type) : résultat stable d'un affichage à l'autre et identique à l'ancien calcul", async () => {
    const A = b.ids.A;
    const seeds: JobSeed[] = [];
    const medias: Media[] = [];
    for (let i = 0; i < 30; i++) {
      const m = await addMedia(A, `égalité-${i}`);
      medias.push(m);
      // Même instant, même type : un échec et un succès (état indépendant de l'ordre
      // seulement si l'on choisit de façon déterministe).
      seeds.push(
        { clientId: A, type: "upload_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "e" },
        { clientId: A, type: "upload_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "f" },
        { clientId: A, type: "upload_media", status: i % 2 ? "pending" : "running", payload: { mediaId: m.id }, at: T0 - MIN },
        { clientId: A, type: "delete_media", status: "succeeded", payload: { mediaId: m.id }, at: T0 - MIN },
      );
    }
    await addJobs(seeds);
    const first = await newStates(b.ctx.a);
    for (let k = 0; k < 3; k++) expect(await newStates(b.ctx.a)).toEqual(first);
    // Tie au même instant : la dernière tâche est celle au plus grand identifiant.
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, medias.map((m) => m.id));
    for (const m of medias) {
      const mine = rows.filter((j) => j.payload.mediaId === m.id);
      expect(mine).toHaveLength(2); // une dernière + une active
      const ties = seeds.filter((s) => s.payload.mediaId === m.id && s.at === T0);
      expect(ties).toHaveLength(2);
      expect(mine[0]!.createdAt.getTime()).toBe(T0);
      expect(mine[1]!.status === "pending" || mine[1]!.status === "running").toBe(true);
    }
    for (const m of medias) expect(first.get(m.id)?.kind).toBe("uploading");
  });

  it("égalité exacte de date entre un envoi et une suppression terminés : choix déterministe (identifiant), stable d'un affichage à l'autre", async () => {
    // Ancien calcul : à date égale, l'envoi l'emportait (ordre de concaténation
    // des deux listes) ; nouveau : le plus grand identifiant. Les deux ne
    // diffèrent que si deux tâches du même média ont exactement la même date
    // (à la microseconde), ce qui n'arrive pas en pratique (tâches créées dans
    // des transactions différentes). On vérifie seulement la stabilité.
    const A = b.ids.A;
    const m = await addMedia(A, "Deux tâches au même instant");
    await addJobs([
      { id: "00000000-0000-4000-8000-000000000001", clientId: A, type: "upload_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "envoi" },
      { id: "ffffffff-ffff-4fff-bfff-ffffffffffff", clientId: A, type: "delete_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "suppression" },
    ]);
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, [m.id]);
    expect(rows.map((j) => j.id)).toEqual(["ffffffff-ffff-4fff-bfff-ffffffffffff"]);
    const first = await newStates(b.ctx.a);
    for (let k = 0; k < 3; k++) expect(await newStates(b.ctx.a)).toEqual(first);
    expect(first.get(m.id)?.kind).toBe("delete_failed");
  });
});

describe("volume", () => {
  it("1 500 médias, 6 tâches chacun : au plus 2 lignes par média, états identiques à l'ancien calcul", async () => {
    const A = b.ids.A;
    const rows: Media[] = [];
    for (let i = 0; i < 1500; i += 250) {
      const batch = await b.handle.db
        .insert(mediaTable)
        .values(
          Array.from({ length: 250 }, (_, k) => ({
            clientId: A,
            name: `m-${i + k}`,
            type: "image" as const,
            sizeBytes: 10,
            mimeType: "image/png",
            ...((i + k) % 7 === 0 ? { xiboMediaId: i + k + 1 } : {}),
          })),
        )
        .returning();
      rows.push(...batch);
    }
    // Une seule tâche active par média (index unique) : la 6e tâche seulement, pour un média sur deux.
    const finals: Job["status"][] = ["succeeded", "failed"];
    const actives: Job["status"][] = ["pending", "running", "waiting"];
    const seeds: JobSeed[] = [];
    rows.forEach((m, i) => {
      for (let k = 0; k < 6; k++) {
        const status = k === 2 && i % 2 === 0 ? actives[i % 3]! : finals[(i + k) % 2]!;
        seeds.push({
          clientId: A,
          type: (i + k) % 3 === 0 ? "delete_media" : "upload_media",
          status,
          payload: { mediaId: m.id },
          at: T0 + k * MIN + (i % 5) * 1000,
          error: status === "failed" ? "Xibo est en erreur (code 500)." : null,
        });
      }
    });
    await addJobs(seeds);
    const latest = await data.jobs.latestMediaJobs(b.ctx.a, rows.map((m) => m.id));
    expect(latest.length).toBeLessThanOrEqual(rows.length * 2);
    expect(latest.length).toBeGreaterThanOrEqual(rows.length);
    expect(await newStates(b.ctx.a)).toEqual(await oldStates(b.ctx.a));
  });

  it("identifiants en double dans la demande : pas de ligne en double", async () => {
    const m = await addMedia(b.ids.A, "Doublon");
    await addJobs([{ clientId: b.ids.A, type: "upload_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "x" }]);
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, [m.id, m.id, m.id]);
    expect(rows).toHaveLength(1);
  });
});
