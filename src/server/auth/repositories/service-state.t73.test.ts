// T73 : « les e-mails d'alerte partent-ils ? », seule lecture de l'état du
// service ouverte aux commerçants : un oui ou un non, rien d'autre.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, serviceState } from "@/server/db/schema";
import { loadClientAlerts } from "@/server/alerts/view";
import { getPublicationState, getScreenContent } from "@/server/publish";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const set = (values: Partial<typeof serviceState.$inferInsert>) =>
  b.handle.db.insert(serviceState).values({ id: 1, ...values }).onConflictDoUpdate({ target: serviceState.id, set: values });

describe("serviceState.alertEmailsWork", () => {
  it("oui seulement si réglés et pas en échec ; même réponse pour tous", async () => {
    const contexts: AccessContext[] = [
      b.ctx.a,
      b.ctx.b,
      { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] },
      { ...b.ctx.admin, actingAsClientId: b.ids.A },
      b.ctx.admin,
    ];
    const answers = async () => [...new Set(await Promise.all(contexts.map((ctx) => data.serviceState.alertEmailsWork(ctx))))];
    expect(await answers()).toEqual([false]);
    await set({ emailEnabled: null, diskFreeBytes: 5 });
    expect(await answers()).toEqual([false]);
    await set({ emailEnabled: true });
    expect(await answers()).toEqual([true]);
    await set({ emailFailingSince: new Date(), emailLastError: "détail" });
    expect(await answers()).toEqual([false]);
    await set({ emailEnabled: false, emailFailingSince: null });
    expect(await answers()).toEqual([false]);
  });

  it("le reste de l'état est toujours refusé à un commerçant ; contexte sans client refusé", async () => {
    await set({ emailEnabled: true });
    for (const ctx of [b.ctx.a, { ...b.ctx.admin, actingAsClientId: b.ids.A }]) {
      await expect(data.serviceState.get(ctx)).rejects.toThrow(AccessDeniedError);
    }
    await expect(data.serviceState.alertEmailsWork({ ...b.ctx.a, clientId: null } as unknown as AccessContext)).rejects.toThrow();
  });
});

describe("« l'équipe Tevee est prévenue »", () => {
  it("publication en échec : seulement si l'e-mail de son alerte est parti (T75b) ; alerte d'écran déjà envoyée : seulement si les e-mails partent ; rien pour l'autre client", async () => {
    const [failed] = await b.handle.db.insert(jobs).values({
      clientId: b.ids.A,
      type: "publish",
      status: "failed",
      payload: { screenId: b.ids.screen1 },
      error: "panne",
    }).returning();
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: "screen_offline",
      message: "x",
      targetType: "screen",
      targetId: b.ids.screen1,
      notifiedAt: new Date(),
    });
    const told = async () => {
      const messages = [
        (await getPublicationState(b.ctx.a, b.ids.screen1, data)).message,
        (await getScreenContent(b.ctx.a, b.ids.screen1, data)).publication.message,
      ];
      const screens = (await loadClientAlerts(b.ctx.a, new Date(), { data })).teamNotifiedScreenIds;
      return [...messages.map((m) => m.includes("l'équipe Tevee est prévenue")), screens.has(b.ids.screen1)];
    };
    expect(await told()).toEqual([false, false, false]);
    expect((await getPublicationState(b.ctx.a, b.ids.screen1, data)).message).toContain("si cela continue, contactez l'équipe Tevee");
    await set({ emailEnabled: true });
    expect(await told()).toEqual([false, false, true]);
    await b.handle.db.insert(alerts).values({ clientId: b.ids.A, type: "job_failed", message: "x", targetType: "job", targetId: failed!.id, notifiedAt: new Date() });
    expect(await told()).toEqual([true, true, true]);
    await set({ emailFailingSince: new Date() });
    expect(await told()).toEqual([true, true, false]);
    await set({ emailFailingSince: null });
    expect((await loadClientAlerts(b.ctx.b, new Date(), { data })).teamNotifiedScreenIds.size).toBe(0);
    await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow();
  });
});
