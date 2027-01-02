// T111 (tour 2) — « Dernier essai échoué : {error}. » : une raison qui finit
// déjà par un point ne donne pas deux points de suite (FR et EN).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";

vi.mock("../gestion-actions", () => ({ renvoyerInvitation: async () => ({ status: "idle" }) }));

const { UserInvitations, withoutFinalPeriod } = await import("./invitations");

function shown(error: string, locale: "fr" | "en") {
  const html = renderToStaticMarkup(
    <UserInvitations
      clientId="c1"
      user={{ id: "u1", name: "Inès" }}
      invitations={[{ id: "i1", state: "en_attente", createdAt: "2026-03-29T00:30:00.000Z", error, stale: true }]}
      canResend={false}
      staleMinutes={15}
      locale={locale}
    />,
  );
  const line = /data-testid="invitation-essai-rate"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
  return line.replace(/&#x27;/g, "'");
}

describe("T111 — dernier essai échoué, sans double point", () => {
  it.each([
    ["fr", "Le serveur a refusé l'adresse.", "Dernier essai échoué\u00a0: Le serveur a refusé l'adresse."],
    ["fr", "Le serveur a refusé l'adresse", "Dernier essai échoué\u00a0: Le serveur a refusé l'adresse."],
    ["fr", "Délai dépassé. ", "Dernier essai échoué\u00a0: Délai dépassé."],
    ["en", "Mailbox unavailable.", "Last attempt failed: Mailbox unavailable."],
    ["en", "Mailbox unavailable", "Last attempt failed: Mailbox unavailable."],
  ] as const)("%s, raison %j → %j", (locale, error, expected) => {
    const text = shown(error, locale);
    expect(text).toBe(expected);
    expect(text).not.toContain("..");
  });

  it("le texte d'origine finit bien par un point (sinon ce test ne prouverait rien)", () => {
    expect(adminFr["admin.invitation.lastError"].endsWith("{error}.")).toBe(true);
    expect(adminEn["admin.invitation.lastError"].endsWith("{error}.")).toBe(true);
  });

  it("points de suspension gardés (raison coupée), un seul point retiré", () => {
    expect(withoutFinalPeriod("coupé…")).toBe("coupé…");
    expect(withoutFinalPeriod("etc...")).toBe("etc...");
    expect(withoutFinalPeriod("fin.")).toBe("fin");
    expect(withoutFinalPeriod("a. b")).toBe("a. b");
  });
});
