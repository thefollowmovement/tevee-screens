// T32 — QA : la désactivation (nouveau chemin `setClientActive` → tâches)
// coupe toujours l'accès du commerçant (session refusée à la requête suivante)
// et sort l'admin de l'espace du client ; l'espace d'un client désactivé ne
// peut pas être rouvert. Un autre client n'est pas touché.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createAuthFixture,
  type AuthFixture,
} from "@/server/auth/auth-test-helpers";
import { createDataAccess, NotFoundError } from "@/server/auth";
import { setClientActive } from "./management";

let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
});
afterAll(async () => {
  await f.close();
});

describe("T32 QA — client désactivé : accès coupé", () => {
  it("commerçant de A déconnecté, admin sorti de l'espace de A, espace non rouvrable ; B garde son accès", async () => {
    const data = createDataAccess(f.handle.db);
    const headersA = await f.login("a", "203.0.113.41");
    const headersB = await f.login("b", "203.0.113.42");
    const headersAdmin = await f.login("admin", "203.0.113.43");
    const admin = (await f.service.getSession(headersAdmin))!;
    await f.service.openClientSpace(admin, f.ids.A);
    expect((await f.service.getSession(headersAdmin))!.actingAs).toBe(true);
    expect(await f.service.getSession(headersA)).not.toBeNull();

    await setClientActive(admin.ctx, f.ids.A, false, {
      data,
      now: new Date("2026-12-10T10:00:00Z"),
    });

    expect(await f.service.getSession(headersA)).toBeNull();
    const afterAdmin = (await f.service.getSession(headersAdmin))!;
    expect(afterAdmin.actingAs).toBe(false);
    await expect(
      f.service.openClientSpace(afterAdmin, f.ids.A),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await f.service.getSession(headersB))?.client?.id).toBe(f.ids.B);
    // Nouvelle connexion refusée tant que A est désactivé.
    await expect(f.login("a", "203.0.113.44")).rejects.toThrow();

    // Réactivé : le commerçant peut se reconnecter.
    await setClientActive(afterAdmin.ctx, f.ids.A, true, {
      data,
      now: new Date("2026-12-10T11:00:00Z"),
    });
    const again = await f.login("a", "203.0.113.45");
    expect((await f.service.getSession(again))?.client?.id).toBe(f.ids.A);
  });
});
