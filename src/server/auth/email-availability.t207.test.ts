// T207 : le réglage de l'envoi d'e-mails, lu par son propre module (sorti de
// ./invitations.ts). Réglé → envoi possible ; pas réglé (« off ») ou pas encore
// noté par le worker (aucune ligne) → refus, avec la bonne raison. Lisible
// aussi dans une transaction (renvoi, T159).
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { serviceState } from "@/server/db/schema";
import { INVITATION_EMAIL_OFF, INVITATION_EMAIL_UNKNOWN, readEmailAvailability, requireEmailSending } from "./email-availability";
import { ValidationError } from "./errors";

let handle: DatabaseHandle;
beforeAll(async () => {
  handle = createDatabase("pglite:memory");
  await handle.migrate();
});
afterAll(async () => {
  await handle.close();
});
beforeEach(async () => {
  await handle.db.delete(serviceState);
});

async function refusal(promise: Promise<unknown>): Promise<ValidationError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  return error as ValidationError;
}

describe("T207 — module email-availability", () => {
  it("envoi réglé : possible, et requireEmailSending laisse passer", async () => {
    await handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
    expect(await readEmailAvailability(handle.db)).toEqual({ canSend: true });
    await expect(requireEmailSending(handle.db)).resolves.toBeUndefined();
  });

  it("envoi pas réglé : refus « off », texte pour l'équipe Tevee", async () => {
    await handle.db.insert(serviceState).values({ id: 1, emailEnabled: false, emailDisabledReason: "ALERT_SMTP_URL manquant(s)" });
    expect(await readEmailAvailability(handle.db)).toEqual({ canSend: false, reason: "off", message: INVITATION_EMAIL_OFF });
    expect((await refusal(requireEmailSending(handle.db))).messageRef).toEqual({ key: "admin.error.invitationEmailOff" });
  });

  it("rien de noté par le worker (aucune ligne) : refus « unknown »", async () => {
    expect(await readEmailAvailability(handle.db)).toEqual({ canSend: false, reason: "unknown", message: INVITATION_EMAIL_UNKNOWN });
    expect((await refusal(requireEmailSending(handle.db))).messageRef).toEqual({ key: "admin.error.invitationEmailUnknown" });
  });

  it("valeur encore vide (ligne sans réglage) : refus « unknown », pas un envoi permis", async () => {
    await handle.db.insert(serviceState).values({ id: 1, emailEnabled: null });
    expect(await readEmailAvailability(handle.db)).toMatchObject({ canSend: false, reason: "unknown" });
    expect((await refusal(requireEmailSending(handle.db))).messageRef).toEqual({ key: "admin.error.invitationEmailUnknown" });
  });

  it("dans une transaction : même lecture, le refus annule la transaction", async () => {
    await handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
    await handle.db.transaction(async (tx) => {
      expect(await readEmailAvailability(tx)).toEqual({ canSend: true });
    });
    await handle.db.update(serviceState).set({ emailEnabled: false });
    const error = await refusal(
      handle.db.transaction(async (tx) => {
        await tx.update(serviceState).set({ emailDisabledReason: "écrit avant le refus" });
        await requireEmailSending(tx);
      }),
    );
    expect(error.messageRef).toEqual({ key: "admin.error.invitationEmailOff" });
    const [row] = await handle.db.select({ reason: serviceState.emailDisabledReason }).from(serviceState);
    expect(row?.reason).toBeNull();
  });

  it("textes avec l'espace insécable devant les deux-points", () => {
    expect(INVITATION_EMAIL_OFF).toContain("\u00a0:");
    expect(INVITATION_EMAIL_UNKNOWN).toContain("\u00a0:");
  });
});

describe("T207 — le dépôt des comptes de l'équipe ne dépend plus du service des invitations", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const importsOf = (text: string) => [...text.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);

  it("repositories/team.ts importe requireEmailSending du module email-availability, rien de ../invitations", () => {
    const imports = importsOf(source("./repositories/team.ts"));
    expect(imports).toContain("../email-availability");
    expect(imports).not.toContain("../invitations");
  });

  it("invitations.ts ne définit plus ces fonctions (pas d'ancien chemin ni de ré-export)", () => {
    const text = source("./invitations.ts");
    expect(text).not.toMatch(/export (async )?function (readEmailAvailability|requireEmailSending)\b/);
    expect(text).not.toMatch(/export\s*\{[^}]*\b(readEmailAvailability|requireEmailSending)\b/);
    expect(importsOf(text)).toContain("./email-availability");
  });
});
