// T182 : une diffusion express remplacée qui reste à l'écran en attendant le
// démarrage de la nouvelle (T133) est signalée par le serveur
// (`waitingReplacement`), sur la même branche que son message « Reste à
// l'écran… » : la page propose alors « Arrêter maintenant ». Les autres
// « Arrêt en cours » (retrait en cours ou en échec) ne le sont jamais.
// Isolation : seule une tâche du client de la diffusion compte.
// Dates : instants passés explicitement (`now`) et `createdAt` posés à la main,
// rien ne dépend de la vraie date (règle T38 : vert avec TEST_AVANCE_JOURS).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcasts, jobs } from "@/server/db/schema";
import { expressDisplayStatus, expressStatusLabel, type ExpressJobInput, type ExpressStatusInput } from "./display";
import { expressOverview, type ExpressView } from "./overview";
import { EXPRESS_MESSAGES } from "./rules";

const now = new Date("2026-11-20T10:30:00Z");
const MIN = 60_000;
const WAITING = EXPRESS_MESSAGES.waitingReplacement;

describe("T182 — expressDisplayStatus : waitingReplacement sur la seule attente du remplacement", () => {
  const cancelled: ExpressStatusInput = {
    status: "cancelled",
    startsAt: new Date(now.getTime() - 20 * MIN),
    endsAt: new Date(now.getTime() + 40 * MIN),
    xiboEventId: 900,
    cancelReason: "replaced",
  };

  it.each(["fr", "en"] as const)("attente du remplacement (%s) : « Arrêt en cours » + message + champ vrai", (locale) => {
    const shown = expressDisplayStatus(cancelled, { status: "waiting", error: WAITING }, now, locale);
    expect(shown).toEqual({
      status: "stopping",
      label: expressStatusLabel("stopping", locale),
      message: translate(locale, "expressSync.waitingReplacement"),
      waitingReplacement: true,
    });
  });

  it("même reconnaissance du motif que le message (espaces autour, espace insécable)", () => {
    for (const error of [`  ${WAITING}  `, WAITING.replace(/ /g, "\u00a0")]) {
      expect(expressDisplayStatus(cancelled, { status: "waiting", error }, now).waitingReplacement).toBe(true);
    }
    // Plus d'événement enregistré mais tâche encore en attente : toujours « Arrêt en cours » qui attend.
    expect(expressDisplayStatus({ ...cancelled, xiboEventId: null }, { status: "waiting", error: WAITING }, now).waitingReplacement).toBe(
      true,
    );
  });

  it.each<[string, ExpressStatusInput, ExpressJobInput | undefined]>([
    ["retrait en cours (tâche lancée)", cancelled, { status: "running", error: null }],
    ["retrait demandé (tâche à faire)", cancelled, { status: "pending", error: null }],
    ["retrait en échec", cancelled, { status: "failed", error: "Erreur" }],
    ["autre attente (visuel en préparation)", cancelled, { status: "waiting", error: EXPRESS_MESSAGES.mediaPreparing }],
    ["attente sans motif", cancelled, { status: "waiting", error: null }],
    ["motif d'attente sur une tâche finie", cancelled, { status: "succeeded", error: WAITING }],
    ["annulée sans tâche, encore enregistrée", cancelled, undefined],
    ["annulée et retirée", { ...cancelled, xiboEventId: null }, { status: "succeeded", error: null }],
    ["en cours", { ...cancelled, status: "active", cancelReason: null }, { status: "waiting", error: WAITING }],
    ["en préparation", { ...cancelled, status: "pending", xiboEventId: null, cancelReason: null }, { status: "waiting", error: WAITING }],
  ])("%s : pas de waitingReplacement (champ absent)", (_case, b, job) => {
    for (const locale of ["fr", "en"] as const) {
      const shown = expressDisplayStatus(b, job, now, locale);
      expect("waitingReplacement" in shown).toBe(false);
      expect(shown.message).not.toBe(translate(locale, "expressSync.waitingReplacement"));
    }
  });
});

describe("T182 — aperçu de la liste (expressOverview) : champ lu par la garde", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await createFixture();
    // Diffusion de A remplacée, encore enregistrée sur ses écrans (T133).
    await f.handle.db
      .update(expressBroadcasts)
      .set({ status: "cancelled", cancelReason: "replaced", xiboEventId: 900 })
      .where(eq(expressBroadcasts.id, f.ids.expressA));
  }, 30_000);
  afterEach(async () => {
    await f?.handle.close();
  });

  let order = 0;
  const job = (clientId: string, status: "pending" | "running" | "waiting" | "failed" | "succeeded", error: string | null = null) =>
    f.handle.db.insert(jobs).values({
      clientId,
      type: "sync_express",
      status,
      error,
      payload: { broadcastId: f.ids.expressA },
      // Ordre explicite (la base date à la milliseconde).
      createdAt: new Date(now.getTime() - 10 * MIN + ++order * 1000),
    });
  const viewOf = async (ctx: Parameters<typeof expressOverview>[0], locale: "fr" | "en" = "fr") => {
    const o = await expressOverview(ctx, { data: f.data, now, locale });
    return [...o.current, ...o.upcoming, ...o.recent].find((v) => v.id === f.ids.expressA);
  };

  it("attente du remplacement (tâche de A) : vrai, en français et en anglais, aussi pour l'admin dans l'espace de A", async () => {
    await job(f.ids.A, "waiting", WAITING);
    for (const [ctx, locale] of [
      [f.ctx.a, "fr"],
      [f.ctx.a, "en"],
      [f.ctx.adminAsA, "fr"],
    ] as const) {
      expect(await viewOf(ctx, locale)).toMatchObject<Partial<ExpressView>>({
        status: "stopping",
        statusLabel: expressStatusLabel("stopping", locale),
        message: translate(locale, "expressSync.waitingReplacement"),
        waitingReplacement: true,
        canCancel: true,
      });
    }
  });

  it.each<["running" | "pending" | "failed", string | null]>([
    ["running", null],
    ["pending", null],
    ["failed", "Erreur"],
  ])("retrait %s : « Arrêt en cours », champ faux", async (status, error) => {
    // Une seule tâche active par diffusion (index unique) : l'attente est finie avant le retrait.
    await job(f.ids.A, "succeeded");
    await job(f.ids.A, status, error);
    expect(await viewOf(f.ctx.a)).toMatchObject({ status: "stopping", waitingReplacement: false, canCancel: true });
  });

  it("diffusion en cours ou sans tâche : champ faux", async () => {
    expect(await viewOf(f.ctx.a)).toMatchObject({ status: "stopping", waitingReplacement: false });
    await f.handle.db
      .update(expressBroadcasts)
      .set({ status: "active", cancelReason: null })
      .where(eq(expressBroadcasts.id, f.ids.expressA));
    expect(await viewOf(f.ctx.a)).toMatchObject({ status: "live", waitingReplacement: false });
  });

  it("isolation : une tâche d'un autre client (plus récente) qui « attend le remplacement » n'allume jamais le champ", async () => {
    await job(f.ids.A, "running");
    await job(f.ids.B, "waiting", WAITING);
    const seen = await viewOf(f.ctx.a);
    expect(seen).toMatchObject({ status: "stopping", waitingReplacement: false, message: null });
    // Et la diffusion de A n'apparaît jamais chez B, même avec sa tâche.
    expect(await viewOf(f.ctx.b)).toBeUndefined();
    const forB = await expressOverview(f.ctx.b, { data: f.data, now });
    expect(JSON.stringify(forB)).not.toContain(f.ids.expressA);
    for (const v of [...forB.current, ...forB.upcoming, ...forB.recent]) expect(v.waitingReplacement).toBe(false);
  });
});
