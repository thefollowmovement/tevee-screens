// T176 : `withLaterRemovals` (fiche d'un client désactivé, « retraits faits
// depuis l'arrêt », T58a / T126) lit maintenant une petite table par type de
// tâche (`sync_campaign` → `campaignId`, `sync_express` → `broadcastId`).
// Cas que les tests T126 ne couvraient pas encore :
//   1. Une tâche en échec d'un AUTRE type (`prepare_screen`, `publish`) qui
//      porte un identifiant de campagne ou de diffusion n'est jamais rendue
//      « réussie », même si une tâche de campagne ou de diffusion a réussi
//      depuis sur cet objet.
//   2. Mauvaise clé : une tâche de campagne qui ne porte qu'un `broadcastId`
//      (ou dont le `campaignId` n'est pas du texte), une tâche de diffusion qui
//      ne porte qu'un `campaignId` : laissées en échec.
//   3. Campagne et diffusion de même identifiant texte, toutes deux en échec,
//      avec des issues opposées : chacune garde la sienne.
//   4. Ordre des lectures inchangé depuis T126 (dernières tâches des
//      campagnes, puis des diffusions ; « encore dans Xibo » des diffusions,
//      puis des campagnes), chacune filtrée sur ce client.
// Isolation (un autre client jamais lu) : déjà couverte par
// `client-state.t126.test.ts` (« client B : même résultat qu'avant, et jamais
// les tâches de A », « isolation : un autre client désactivé ne voit aucune de
// ces tâches ») et `client-state.t126.qa.test.ts` (« isolation stricte ») ;
// rappelée ici par le cas 4 (chaque lecture porte l'identifiant du client) et
// par des échecs plus récents d'un autre client qui ne comptent pas (cas 1).
// Dates : seulement des écarts entre tâches ; rien ne dépend de l'heure.
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { campaignXiboEvents, campaigns, clients, expressBroadcasts, jobs } from "@/server/db/schema";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import { CLIENT_STATE_AT_KEY, CLIENT_STATE_KEY, latestClientStateJobs } from "./client-state";

const AT = "2026-12-01T10:00:00.000Z";
const T0 = Date.parse(AT);
const MIN = 60_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN);

/** Tâche du suivi de la désactivation (marqueur « inactive » à `AT`). */
const tracked = (payload: Record<string, unknown>) => ({ ...payload, [CLIENT_STATE_KEY]: "inactive", [CLIENT_STATE_AT_KEY]: AT });

type Status = "failed" | "succeeded";
type Kind = "sync_campaign" | "sync_express" | "prepare_screen" | "publish";

describe("T176 : une table par type, lue par le type de la tâche", () => {
  let f: Fixture;
  const logged: LoggedQuery[] = [];
  const db = () => f.handle.db;

  const job = (id: string, clientId: string, type: Kind, status: Status, minutes: number, payload: Record<string, unknown>) => ({
    id,
    clientId,
    type,
    status,
    payload,
    createdAt: at(minutes),
  });

  beforeAll(async () => {
    f = await createFixture();
    const { A, B, mediaA, screenA } = f.ids;
    await db().update(clients).set({ active: false }).where(inArray(clients.id, [A, B]));
    const campaignBase = {
      frequency: "daily" as const,
      allDay: false,
      startTime: "08:00",
      endTime: "11:00",
      startDate: "2026-11-23",
      mode: "replace" as const,
    };
    await db()
      .insert(campaigns)
      .values(["autre-type", "cle", "meme-id"].map((id) => ({ ...campaignBase, id: `t176-${id}`, clientId: A, name: id })));
    const ended = { startsAt: at(-120), endsAt: at(-60), mediaId: mediaA, status: "ended" as const, clientId: A };
    await db()
      .insert(expressBroadcasts)
      .values([
        { ...ended, id: "t176-autre-type" },
        { ...ended, id: "t176-cle" },
        // Même identifiant que la campagne « t176-meme-id », encore dans Xibo.
        { ...ended, id: "t176-meme-id", xiboEventId: 17601 },
      ]);
    await db()
      .insert(jobs)
      .values([
        // 1. Autres types : `prepare_screen` (écran du client) et `publish` en
        //    échec dans le suivi, sur un objet dont la campagne et la diffusion
        //    du suivi, en échec aussi, ont réussi depuis (rien dans Xibo) :
        //    celles-ci sont rendues « réussies », les autres types jamais.
        job("j-prep", A, "prepare_screen", "failed", 0, tracked({ screenId: screenA, campaignId: "t176-autre-type", broadcastId: "t176-autre-type" })),
        job("j-pub", A, "publish", "failed", 0, tracked({ screenId: screenA, campaignId: "t176-autre-type", broadcastId: "t176-autre-type" })),
        job("j-autre-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "t176-autre-type" })),
        job("j-autre-e0", A, "sync_express", "failed", 0, tracked({ broadcastId: "t176-autre-type" })),
        job("j-autre-c", A, "sync_campaign", "succeeded", 5, { campaignId: "t176-autre-type" }),
        job("j-autre-e", A, "sync_express", "succeeded", 6, { broadcastId: "t176-autre-type" }),
        // Échecs plus récents d'un AUTRE client sur les mêmes objets : jamais
        // lus (sinon ce seraient les « dernières tâches », en échec).
        job("j-autre-cB", B, "sync_campaign", "failed", 7, { campaignId: "t176-autre-type" }),
        job("j-autre-eB", B, "sync_express", "failed", 8, { broadcastId: "t176-autre-type" }),
        // 2. Mauvaise clé pour le type. « t176-cle » est lue pour les deux
        //    genres (tâches du suivi bien formées, rendues « réussies ») : une
        //    lecture par la mauvaise clé rendrait aussi les autres « réussies ».
        job("j-cle-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "t176-cle" })),
        job("j-cle-e0", A, "sync_express", "failed", 0, tracked({ broadcastId: "t176-cle" })),
        job("j-c-sans-cle", A, "sync_campaign", "failed", 0, tracked({ broadcastId: "t176-cle" })),
        job("j-c-num", A, "sync_campaign", "failed", 0, tracked({ campaignId: 176, broadcastId: "t176-cle" })),
        job("j-e-sans-cle", A, "sync_express", "failed", 0, tracked({ campaignId: "t176-cle" })),
        job("j-cle-c", A, "sync_campaign", "succeeded", 5, { campaignId: "t176-cle", broadcastId: "t176-cle" }),
        job("j-cle-e", A, "sync_express", "succeeded", 6, { broadcastId: "t176-cle", campaignId: "t176-cle" }),
        // 3. Même identifiant texte : la campagne est retirée (réussite depuis,
        //    aucun passage), la diffusion est encore dans Xibo (événement).
        job("j-meme-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "t176-meme-id" })),
        job("j-meme-e0", A, "sync_express", "failed", 1, tracked({ broadcastId: "t176-meme-id" })),
        job("j-meme-c1", A, "sync_campaign", "succeeded", 5, { campaignId: "t176-meme-id" }),
        job("j-meme-e1", A, "sync_express", "succeeded", 6, { broadcastId: "t176-meme-id" }),
      ]);
  });
  afterAll(() => f.handle.close());

  const statuses = async () => {
    const latest = await latestClientStateJobs(withQueryLog(db(), logged).db, f.ctx.admin, f.ids.A);
    expect(latest?.marker).toBe("inactive");
    return Object.fromEntries(latest!.jobs.map((j) => [j.id, j.status]));
  };

  it("tâche en échec d'un autre type (prepare_screen, publish) : jamais rendue « réussie »", async () => {
    const now = await statuses();
    expect(now["j-prep"]).toBe("failed");
    expect(now["j-pub"]).toBe("failed");
    // Témoins : la campagne et la diffusion du même objet sont bien rendues « réussies »
    // (et les échecs plus récents de l'autre client ne comptent pas).
    expect(now["j-autre-c0"]).toBe("succeeded");
    expect(now["j-autre-e0"]).toBe("succeeded");
    expect(Object.keys(now).filter((id) => id.endsWith("B"))).toEqual([]);
  });

  it("clé qui ne correspond pas au type (ou pas du texte) : tâche laissée en échec", async () => {
    const now = await statuses();
    expect(now["j-c-sans-cle"]).toBe("failed");
    expect(now["j-c-num"]).toBe("failed");
    expect(now["j-e-sans-cle"]).toBe("failed");
    expect(now["j-cle-c0"]).toBe("succeeded");
    expect(now["j-cle-e0"]).toBe("succeeded");
  });

  it("campagne et diffusion de même identifiant texte : chacune garde son issue", async () => {
    const now = await statuses();
    expect(now["j-meme-c0"]).toBe("succeeded");
    expect(now["j-meme-e0"]).toBe("failed");
    // Témoin inverse : la campagne a maintenant un passage, la diffusion plus d'événement.
    await db().insert(campaignXiboEvents).values({ campaignId: "t176-meme-id", xiboEventId: 17602, displayGroupId: 1 });
    await db().update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, "t176-meme-id"));
    try {
      const swapped = await statuses();
      expect(swapped["j-meme-c0"]).toBe("failed");
      expect(swapped["j-meme-e0"]).toBe("succeeded");
    } finally {
      await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, "t176-meme-id"));
      await db().update(expressBroadcasts).set({ xiboEventId: 17601 }).where(eq(expressBroadcasts.id, "t176-meme-id"));
    }
  });

  it("ordre des lectures : dernières tâches (campagnes, diffusions), puis « encore dans Xibo » (diffusions, campagnes), toutes sur ce client", async () => {
    logged.length = 0;
    await statuses();
    const reads = logged.flatMap(({ query, params }) => {
      if (/^select distinct on/i.test(query) && query.includes("->> 'campaignId'")) return [{ name: "dernière campagne", params }];
      if (/^select distinct on/i.test(query) && query.includes("->> 'broadcastId'")) return [{ name: "dernière diffusion", params }];
      if (/^select\b[\s\S]*\bfrom "express_broadcasts"/i.test(query) && /"xibo_event_id" is not null/i.test(query)) {
        return [{ name: "diffusions dans Xibo", params }];
      }
      if (/^select distinct\b[\s\S]*\bfrom "campaigns" inner join "campaign_xibo_events"/i.test(query)) return [{ name: "campagnes dans Xibo", params }];
      return [];
    });
    expect(reads.map((r) => r.name)).toEqual([
      "dernière campagne",
      "dernière diffusion",
      "diffusions dans Xibo",
      "campagnes dans Xibo",
    ]);
    for (const { params } of reads) {
      expect(params).toContain(f.ids.A);
      expect(params).not.toContain(f.ids.B);
    }
    // Une seule lecture de chaque sorte.
    expect(new Set(reads.map((r) => r.name)).size).toBe(reads.length);
  });
});
