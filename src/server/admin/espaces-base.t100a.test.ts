// T100a, de bout en bout côté base (PGlite) : une tâche de préparation dont
// une étape « sautée » a été enregistrée par le worker avec l'ancien texte
// (espace ordinaire avant « : »), ou avec une espace insécable / fine
// insécable, lue par la page d'un écran de l'équipe Tevee (`loadAdminScreen`).
// Anglais : bonne traduction ; français : libellé tel qu'enregistré. Un
// commerçant n'y a pas accès.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { AccessDeniedError, createDataAccess, type DataAccess } from "@/server/auth";
import { jobs } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { spaceVariants } from "@/test-utils/espaces";
import { loadAdminScreen } from "./overview";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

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

// Dernier dimanche d'octobre : 02:30 heure de Paris existe deux fois.
const AT = new Date("2026-10-25T00:30:00Z");
const NOW = new Date("2026-10-25T03:00:00Z");

describe("page d'un écran : étape « sautée » enregistrée avec l'une ou l'autre espace", () => {
  it("anglais traduit, français tel qu'enregistré, sous les trois écritures", async () => {
    const variants = spaceVariants(translateAdmin("fr", "admin.prepare.skipped.collectOffline")).all;
    const screens = [b.ids.screen1, b.ids.screen2, b.ids.screen3];
    const owners = [b.ids.A, b.ids.B, b.ids.A];
    for (const [i, label] of variants.entries()) {
      await b.handle.db.insert(jobs).values({
        clientId: owners[i]!,
        type: "prepare_screen",
        status: "succeeded",
        payload: { screenId: screens[i]! },
        steps: [
          { key: "folder", label: translateAdmin("fr", "admin.prepare.step.folder"), status: "succeeded" },
          { key: "collect", label, status: "skipped" },
        ],
        createdAt: new Date(AT.getTime() + i * 60_000),
        finishedAt: new Date(AT.getTime() + i * 60_000 + 30_000),
        createdByRole: "admin",
      });
    }
    for (const [i, label] of variants.entries()) {
      const en = (await loadAdminScreen(b.ctx.admin, screens[i]!, NOW, { data, locale: "en" })).screen.latestJob!;
      expect(en.state).toBe("succeeded");
      expect(en.steps.map((s) => s.label)).toEqual([
        translateAdmin("en", "admin.prepare.step.folder"),
        translateAdmin("en", "admin.prepare.skipped.collectOffline"),
      ]);
      const fr = (await loadAdminScreen(b.ctx.admin, screens[i]!, NOW, { data, locale: "fr" })).screen.latestJob!;
      expect(fr.steps[1]!.label).toBe(label);
    }
  });

  it("libellé inconnu en base : jamais pris pour une étape sautée (nom de l'étape en anglais)", async () => {
    const near = translateAdmin("fr", "admin.prepare.skipped.collectOffline").replace(/\s:/, ":");
    await b.handle.db.insert(jobs).values({
      clientId: b.ids.A,
      type: "prepare_screen",
      status: "succeeded",
      payload: { screenId: b.ids.screen1 },
      steps: [{ key: "collect", label: near, status: "skipped" }],
      createdAt: AT,
      finishedAt: AT,
      createdByRole: "admin",
    });
    const en = (await loadAdminScreen(b.ctx.admin, b.ids.screen1, NOW, { data, locale: "en" })).screen.latestJob!;
    expect(en.steps[0]!.label).toBe(translateAdmin("en", "admin.prepare.step.collect"));
  });

  it("revérification en échec relue de la base : « Xibo n'a pas répondu » reconnu sous les trois écritures", async () => {
    for (const [i, error] of spaceVariants(RECONCILE_XIBO_FAILED).all.entries()) {
      const [row] = await b.handle.db
        .insert(jobs)
        .values({
          clientId: b.ids.A,
          type: "reconcile",
          status: "failed",
          payload: { screenId: b.ids.screen1 },
          error,
          createdAt: new Date(AT.getTime() + i * 60_000),
          finishedAt: new Date(AT.getTime() + i * 60_000),
          createdByRole: "admin",
        })
        .returning();
      const read = (await data.jobs.list(b.ctx.admin, {})).find((j) => j.id === row!.id)!;
      expect(read.error).toBe(error);
      expect(reconcileCheckView(read, NOW, "en", { showCampaigns: true }).text).toBe(translateAdmin("en", "admin.check.xiboFailed"));
      expect(reconcileCheckView(read, NOW, "fr", { showCampaigns: true }).text).toBe(translateAdmin("fr", "admin.check.xiboFailed"));
    }
  });

  it("isolation : un commerçant (même celui de l'écran) n'a pas accès à la page", async () => {
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.B }]) {
      await expect(loadAdminScreen(ctx, b.ids.screen1, NOW, { data, locale: "en" })).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});
