// T199 (QA) — page « Équipe Tevee » : message après changement d'adresse d'un
// membre dont l'invitation a expiré, et dates « heure de Paris ».
// - toutes les combinaisons du message : sans `team`, exactement les phrases
//   d'avant T199 (sauf les cas changés exprès par T201) ; avec `team`, les phrases d'équipe seulement quand il faut
//   une nouvelle invitation (jamais « déconnectée », jamais « Nouveau mot de
//   passe initial ») ;
// - les textes citent les vrais libellés des boutons (FR et EN) ;
// - la page donne `teamMember` à chaque carte, la fiche d'un client non ;
// - membre sans aucune invitation (base retouchée), adresse changée deux fois ;
// - dates autour des changements d'heure de 2025 (passés, règle T38), minuit
//   du jour de l'an, raison d'échec piégée (échappée), dernière connexion réelle
//   (relative à Date.now : compatible TEST_AVANCE_JOURS=366) ;
// - isolation : compte client et admin dans l'espace d'un client.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { createAuthFixture, EMAILS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { emailChangeLines, type EmailChangeLine } from "../clients/adresse-email";
import type { EmailChangeFormState } from "../gestion-actions";
import type { TeamMemberFormState, TeamResendState } from "./actions";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  revalidated: [] as string[],
  buttons: [] as Array<{ user: { id: string }; own?: boolean; teamMember?: boolean }>,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound("404");
  },
  usePathname: () => "/admin/equipe",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => void state.revalidated.push(p),
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// Le vrai bouton, dont on note les propriétés reçues de la page.
vi.mock("../clients/adresse-email", async (importOriginal) => {
  const original = await importOriginal<typeof import("../clients/adresse-email")>();
  return {
    ...original,
    ChangeEmailButton: (props: Parameters<typeof original.ChangeEmailButton>[0]) => {
      state.buttons.push(props);
      return original.ChangeEmailButton(props);
    },
  };
});

type Changed = Extract<EmailChangeFormState, { status: "changed" }>;

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;
const nextIp = () => `192.0.2.${((ip += 1) % 250) + 1}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t199-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  state.revalidated = [];
  state.buttons = [];
  await db.delete(sessions);
  await db.delete(emailChangeNotices);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(users).set({ email: EMAILS.admin }).where(eq(users.id, f.ids.admin));
  await db.update(users).set({ email: EMAILS.a }).where(eq(users.id, f.ids.userA));
  await smtp(true);
});

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "admin" | "a" | "admin dans l'espace de A") {
  state.headers = await f.login(who === "a" ? "a" : "admin", nextIp());
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
}
async function act<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const shown = (html: string) => html.replace(/<[^>]+>/g, "");

async function page(): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    return renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
function cardOf(html: string, userId: string): string {
  const start = html.indexOf(`data-membre="${userId}"`);
  expect(start, `carte de ${userId}`).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</li>", start));
}
async function userByEmail(email: string) {
  const [row] = await f.handle.db.select().from(users).where(eq(users.email, email));
  return row;
}
const address = () => `t199-qa-${(n += 1)}@tevee.example.com`;

async function invitedMember({ expired }: { expired: boolean }) {
  await as("admin");
  const email = address();
  const { inviterMembre } = await import("./actions");
  expect(await act<TeamMemberFormState>(() => inviterMembre({ status: "idle" }, form({ nom: "Nina Équipe", email })))).toMatchObject({
    status: "invited",
  });
  const user = (await userByEmail(email))!;
  if (expired) await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, user.id));
  return user;
}
async function changeEmail(userId: string, email: string) {
  const { modifierAdresseEmail } = await import("../gestion-actions");
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form({ userId, email })));
}
async function changed(userId: string, email: string): Promise<Changed> {
  const result = await changeEmail(userId, email);
  if (typeof result === "string" || result.status !== "changed") throw new Error(JSON.stringify(result));
  return result;
}
const resend = async (userId: string) => {
  const { renvoyerInvitationMembre } = await import("./actions");
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};

/** `emailChangeLines` tel qu'il était sur `develop` avant T199 (référence). */
function linesBeforeT199(state: Changed): EmailChangeLine[] {
  const lines: EmailChangeLine[] = [];
  const sending = state.notices === "queued";
  if (state.own) lines.push("admin.emailChange.ownSignedIn");
  else if (state.needsInvitation) lines.push("admin.emailChange.needsInvitation");
  else if (state.invitation) {
    const clientOff = state.clientDeactivated === true;
    const held = !state.active && clientOff ? "Both" : !state.active ? "Account" : clientOff ? "Client" : null;
    const goes = sending && state.invitation.emailSending && held === null;
    lines.push(goes ? "admin.emailChange.invitationResent" : "admin.emailChange.invitationPrepared");
    if (held !== null) lines.push(`admin.emailChange.invitationHeld${held}`);
  } else lines.push("admin.emailChange.signedOut");
  if (!state.active) lines.push("admin.emailChange.stillDeactivated");
  if (sending) lines.push(state.invitation ? "admin.emailChange.noticesQueuedOld" : "admin.emailChange.noticesQueued");
  else if (state.invitation) lines.push("admin.emailChange.invitationWaiting");
  else if (state.needsInvitation) lines.push("admin.emailChange.needsInvitationEmailOff");
  else lines.push(state.own ? "admin.emailChange.noticesOff" : "admin.emailChange.noticesOffTell");
  return lines;
}

/** Toutes les réponses possibles de l'action (needsInvitation exclut une invitation qui repart). */
function allStates(): Changed[] {
  const out: Changed[] = [];
  for (const own of [false, true])
    for (const active of [true, false])
      for (const clientDeactivated of [false, true])
        for (const notices of ["queued", "emailOff"] as const)
          for (const kind of ["needs", "none", "sending", "waiting"] as const)
            out.push({
              status: "changed",
              userId: "u",
              name: "Nina",
              email: "nina@example.com",
              active,
              ...(clientDeactivated ? { clientDeactivated: true as const } : {}),
              own,
              invitation: kind === "sending" ? { emailSending: true } : kind === "waiting" ? { emailSending: false } : null,
              needsInvitation: kind === "needs",
              notices,
            });
  return out;
}
const label = (s: Changed) => JSON.stringify({ ...s, status: undefined, userId: undefined, name: undefined, email: undefined });
/**
 * Cas changés exprès par T201 (vérifiés par `adresse-email.t201.test.tsx`) : invitation
 * à donner sur la fiche d'un client, et invitation repartie mais retenue (compte ou
 * client désactivé). Tous les autres gardent exactement les phrases d'avant T199.
 */
const changedByT201 = (s: Changed, team: boolean) =>
  !s.own && ((s.needsInvitation && !team) || (!s.needsInvitation && s.invitation !== null && (!s.active || s.clientDeactivated === true)));

describe("T199 QA — message de réussite, toutes les combinaisons", () => {
  it.each(allStates().map((s) => [label(s), s] as const))("%s : sans `team` = avant T199 ; avec `team`, seule l'invitation à renvoyer change", (_l, s) => {
    if (!changedByT201(s, false)) {
      expect(emailChangeLines(s)).toEqual(linesBeforeT199(s));
      expect(emailChangeLines(s, { team: false })).toEqual(linesBeforeT199(s));
    }
    const team = emailChangeLines(s, { team: true });
    const teamKeys = team.filter((k) => k.startsWith("admin.emailChange.team"));
    if (!s.needsInvitation || s.own) {
      if (!changedByT201(s, true)) expect(team).toEqual(linesBeforeT199(s));
      return;
    }
    // Il faut une nouvelle invitation : exactement une phrase d'équipe, jamais le conseil des commerçants.
    expect(teamKeys).toHaveLength(1);
    expect(team).not.toContain("admin.emailChange.needsInvitationEmailOff");
    expect(team).not.toContain("admin.emailChange.signedOut");
    expect(team[0]).toBe("admin.emailChange.needsInvitation");
    expect(team.includes("admin.emailChange.stillDeactivated")).toBe(!s.active);
    const expected =
      s.notices === "queued"
        ? s.active
          ? "admin.emailChange.teamResendHint"
          : "admin.emailChange.teamResendAfterReactivation"
        : s.active
          ? "admin.emailChange.teamNeedsInvitationEmailOff"
          : "admin.emailChange.teamNeedsInvitationEmailOffDeactivated";
    expect(teamKeys).toEqual([expected]);
    // Envoi non réglé : jamais « un e-mail d'information part ».
    if (s.notices === "emailOff") expect(team.some((k) => k.startsWith("admin.emailChange.noticesQueued"))).toBe(false);
    for (const locale of ["fr", "en"] as const) {
      const text = team.map((k) => translateAdmin(locale, k)).join(" ");
      expect(text).not.toMatch(/déconnectée|signed out|Nouveau mot de passe initial|New initial password/);
    }
  });

  it("les phrases d'équipe citent les vrais libellés des boutons de la carte (FR « … », EN “…”)", () => {
    const keys = [
      "admin.emailChange.teamResendHint",
      "admin.emailChange.teamResendAfterReactivation",
      "admin.emailChange.teamNeedsInvitationEmailOff",
      "admin.emailChange.teamNeedsInvitationEmailOffDeactivated",
    ] as const;
    for (const key of keys) {
      expect(adminFr[key]).toContain(`«\u00a0${adminFr["admin.invitation.resend"]}\u00a0»`);
      expect(adminEn[key]).toContain(`“${adminEn["admin.invitation.resend"]}”`);
      expect(adminFr[key]).not.toMatch(/ [:;?!»]|« /);
      expect(adminEn[key]).not.toMatch(/\u00a0|\u202f/);
    }
    for (const key of ["admin.emailChange.teamResendAfterReactivation", "admin.emailChange.teamNeedsInvitationEmailOffDeactivated"] as const) {
      expect(adminFr[key]).toContain(`«\u00a0${adminFr["admin.team.reactivate"]}\u00a0»`);
      expect(adminEn[key]).toContain(`“${adminEn["admin.team.reactivate"]}”`);
    }
  });
});

describe("T199 QA — la page donne `teamMember` à chaque carte ; la fiche d'un client non", () => {
  it("chaque « Modifier l'adresse e-mail » de la page Équipe reçoit `teamMember`", async () => {
    const member = await invitedMember({ expired: true });
    const html = await page();
    expect(html).toContain(`data-membre="${member.id}"`);
    const ids = state.buttons.map((b) => b.user.id);
    expect(ids).toEqual(expect.arrayContaining([member.id, f.ids.admin]));
    for (const b of state.buttons) expect(b.teamMember, `bouton de ${b.user.id}`).toBe(true);
    expect(state.buttons.find((b) => b.user.id === f.ids.admin)?.own).toBe(true);
  });

  it("aucune autre page ne passe `teamMember` (fiche d'un client, « Mon compte ») : les commerçants gardent leurs textes", async () => {
    const root = path.resolve(process.cwd(), "src/app/admin");
    const files = (await readdir(root, { recursive: true }))
      .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p))
      .map((p) => path.join(root, p));
    const users: string[] = [];
    for (const file of files) if (/\bteamMember\b/.test(await readFile(file, "utf8"))) users.push(path.relative(root, file));
    expect(users.sort()).toEqual(["clients/adresse-email.tsx", "equipe/page.tsx"]);
  });
});

describe("T199 QA — cas limites sur la page", () => {
  it("membre sans aucune invitation (base retouchée) : message « nouvelle invitation » ; la carte propose « Renvoyer l'invitation », qui répond « Aucune invitation pour ce compte »", async () => {
    const member = await invitedMember({ expired: true });
    await f.handle.db.delete(invitations).where(eq(invitations.userId, member.id));
    const result = await changed(member.id, "nina.sans.invitation@tevee.example.com");
    expect(result).toMatchObject({ needsInvitation: true, invitation: null });
    expect(emailChangeLines(result, { team: true })).toEqual([
      "admin.emailChange.needsInvitation",
      "admin.emailChange.teamResendHint",
      "admin.emailChange.noticesQueued",
    ]);
    const card = decode(cardOf(await page(), member.id));
    expect(card).toContain('data-etat="aucune"');
    expect(card).toContain(adminFr["admin.team.invitationMissing"]);
    expect(card).toContain("Renvoyer l'invitation");
    // Comportement T157 (limite connue, voir T152b reprises) : le bouton conseillé refuse.
    expect(await resend(member.id)).toEqual({ status: "error", message: adminFr["admin.error.invitationNotFound"] });
  });

  it("adresse changée deux fois de suite (invitation expirée) : même message les deux fois, la carte montre la dernière adresse, le renvoi marche", async () => {
    const member = await invitedMember({ expired: true });
    const first = await changed(member.id, "nina.une@tevee.example.com");
    const second = await changed(member.id, "nina.deux@tevee.example.com");
    expect(emailChangeLines(second, { team: true })).toEqual(emailChangeLines(first, { team: true }));
    expect(second.email).toBe("nina.deux@tevee.example.com");
    const card = decode(cardOf(await page(), member.id));
    expect(card).toContain("nina.deux@tevee.example.com");
    expect(card).not.toContain("nina.une@tevee.example.com");
    expect(card).toContain('data-etat="expiree"');
    expect(await resend(member.id)).toMatchObject({ status: "resent" });
    expect(decode(cardOf(await page(), member.id))).toContain('data-etat="en_attente"');
  });

  it("admin en anglais : réponse de l'action traduite par les mêmes clés ; carte et renvoi en anglais", async () => {
    const member = await invitedMember({ expired: true });
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const result = await changed(member.id, "nina.english@tevee.example.com");
    expect(emailChangeLines(result, { team: true }).map((k) => translateAdmin("en", k))).toEqual([
      adminEn["admin.emailChange.needsInvitation"],
      adminEn["admin.emailChange.teamResendHint"],
      adminEn["admin.emailChange.noticesQueued"],
    ]);
    const card = decode(cardOf(await page(), member.id));
    expect(card).toContain("Send the invitation again");
    expect(card).toContain("(Paris time)");
    expect(await resend(member.id)).toMatchObject({ status: "resent" });
  });
});

describe("T199 QA — dates « heure de Paris »", () => {
  // Derniers dimanches de mars (30) et d'octobre (26) 2025, minuit du 1er janvier 2026 : dates passées.
  const CASES = [
    { iso: "2025-03-30T00:59:00.000Z", fr: "30/03/2025 01:59 (heure de Paris)", en: "Mar 30, 2025, 1:59\u00a0AM (Paris time)" },
    { iso: "2025-03-30T01:00:00.000Z", fr: "30/03/2025 03:00 (heure de Paris)", en: "Mar 30, 2025, 3:00\u00a0AM (Paris time)" },
    { iso: "2025-10-26T00:00:00.000Z", fr: "26/10/2025 02:00 (heure d'été, heure de Paris)", en: "Oct 26, 2025, 2:00\u00a0AM (summer time, Paris time)" },
    { iso: "2025-10-26T01:00:00.000Z", fr: "26/10/2025 02:00 (heure d'hiver, heure de Paris)", en: "Oct 26, 2025, 2:00\u00a0AM (winter time, Paris time)" },
    { iso: "2025-10-26T02:00:00.000Z", fr: "26/10/2025 03:00 (heure de Paris)", en: "Oct 26, 2025, 3:00\u00a0AM (Paris time)" },
    { iso: "2025-12-31T23:00:00.000Z", fr: "01/01/2026 00:00 (heure de Paris)", en: "Jan 1, 2026, 12:00\u00a0AM (Paris time)" },
  ];

  it.each(CASES)("$iso : FR « $fr », EN « $en » (dernière connexion et invitation)", async ({ iso, fr, en }) => {
    const member = await invitedMember({ expired: false });
    await f.handle.db.update(invitations).set({ createdAt: new Date(iso) }).where(eq(invitations.userId, member.id));
    await f.handle.db.update(sessions).set({ createdAt: new Date(iso) }).where(eq(sessions.userId, f.ids.admin));
    for (const [locale, expected] of [["fr", fr], ["en", en]] as const) {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      const html = decode(await page());
      expect(shown(cardOf(html, f.ids.admin))).toContain(expected);
      expect(shown(cardOf(html, member.id))).toContain(`${locale === "fr" ? "créée le" : "created on"} ${expected}`);
    }
  });

  it("dernière connexion réelle (heure de la base) : « (heure de Paris) », instant exact dans <time>", async () => {
    await as("admin");
    const [session] = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.admin));
    const own = decode(cardOf(await page(), f.ids.admin));
    expect(own).toContain(`<time dateTime="${session!.createdAt.toISOString()}">`);
    expect(shown(own)).toMatch(/Dernière connexion\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} \((heure d'été, |heure d'hiver, )?heure de Paris\)/);
  });

  it("échec d'envoi avec une raison piégée : la raison reste du texte (échappée), la date dit « heure de Paris »", async () => {
    const member = await invitedMember({ expired: false });
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "failed", emailLastError: `<img src=x onerror="alert(1)"> {date}`, createdAt: new Date("2025-07-14T10:05:00.000Z") })
      .where(eq(invitations.userId, member.id));
    const card = cardOf(await page(), member.id);
    expect(card).not.toContain("<img");
    expect(card).toContain("&lt;img");
    expect(shown(decode(card))).toContain(
      `${adminFr["admin.invitation.state.echec"]} · créée le 14/07/2025 12:05 (heure de Paris) · Raison\u00a0: <img src=x onerror="alert(1)"> {date}`.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    );
  });
});

describe("T199 QA — isolation", () => {
  it.each(["a", "admin dans l'espace de A"] as const)("%s : page refusée ; changement d'adresse et renvoi d'un membre expiré refusés, rien ne change", async (who) => {
    const member = await invitedMember({ expired: true });
    await as(who);
    expect(await page()).toBe(who === "a" ? "404" : "→ /ecrans");
    expect(await changeEmail(member.id, "pirate@example.com")).toBe("404");
    expect(await changeEmail(f.ids.admin, "pirate2@example.com")).toBe("404");
    expect(await resend(member.id)).toBe("404");
    expect((await userByEmail(member.email))?.id).toBe(member.id);
    expect(await userByEmail("pirate@example.com")).toBeUndefined();
    expect(await userByEmail("pirate2@example.com")).toBeUndefined();
    expect(await f.handle.db.select().from(emailChangeNotices)).toEqual([]);
  });
});
