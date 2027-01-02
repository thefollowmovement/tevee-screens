// T111 (QA) — textes ajoutés : présents en français et en anglais, mêmes
// variables, anglais sans français, typographie française (espace insécable
// avant « : » et « ; »), aucun jargon Xibo ni code HTTP.
import { describe, expect, it } from "vitest";
import { adminEn } from "./en";
import { adminFr } from "./fr";

const KEYS = ["admin.invitation.lastError", "admin.invitation.retryOverdue", "admin.error.invitationClosedByPassword"] as const;
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("T111 QA — textes des reprises d'invitations", () => {
  it.each(KEYS)("%s : FR et EN présents, différents, mêmes variables", (key) => {
    const fr = adminFr[key];
    const en = adminEn[key];
    expect(fr.length).toBeGreaterThan(10);
    expect(en.length).toBeGreaterThan(10);
    expect(en).not.toBe(fr);
    expect(vars(en)).toEqual(vars(fr));
  });

  it.each(KEYS)("%s : anglais sans français, français avec espaces insécables", (key) => {
    expect(adminEn[key]).not.toMatch(/[àâçéèêëîïôûùü\u00a0]|\b(le|la|les|vous|essai|invitation annulée)\b/i);
    // Aucune espace ordinaire (ni absence d'espace) avant « : » ou « ; » en français.
    expect(adminFr[key]).not.toMatch(/(?:^|[^\u00a0]):|(?:^|[^\u00a0]);/);
  });

  it.each(KEYS)("%s : ni Xibo, ni code HTTP, ni chemin d'API", (key) => {
    for (const text of [adminFr[key], adminEn[key]]) expect(text).not.toMatch(/xibo|\b[1-5]\d\d\b|\/api\/|http/i);
  });

  it("variables attendues : {error} pour la dernière erreur, {minutes} pour le retard", () => {
    expect(vars(adminFr["admin.invitation.lastError"])).toEqual(["error"]);
    expect(vars(adminFr["admin.invitation.retryOverdue"])).toEqual(["minutes"]);
    expect(vars(adminFr["admin.error.invitationClosedByPassword"])).toEqual([]);
  });

  it("le message dédié n'est pas celui de « déjà acceptée »", () => {
    expect(adminFr["admin.error.invitationClosedByPassword"]).not.toBe(adminFr["admin.error.invitationAccepted"]);
    expect(adminEn["admin.error.invitationClosedByPassword"]).not.toBe(adminEn["admin.error.invitationAccepted"]);
  });
});
