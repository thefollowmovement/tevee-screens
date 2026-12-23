// T14zb : détail d'erreur des lignes « E-mail d'alerte … » du journal du
// worker (`safeMessage`). Masquage des identifiants SMTP (T14n) gardé et fait
// avant tout le reste ; en plus, ESC et autres caractères de contrôle,
// caractères bidirectionnels et moitiés d'emoji isolées échappés de façon
// visible, comme le reste du journal ; une seule ligne, 500 unités au plus,
// jamais un échappement ni un emoji coupés. Base factice qui échoue : aucun
// envoi, adresses example.com.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { logValue } from "./log-text";
import { createAlertNotifier, type AlertMailer } from "./notify";

const USER = "alertes-zb@example.com";
const PASSWORD = "Zb7-smtp-t14zb-Kq";
const env = (password = PASSWORD) => ({
  ALERT_SMTP_URL: `smtps://${encodeURIComponent(USER)}:${encodeURIComponent(password)}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";
const HEAD = "Error: ".length;
const MAX = 500;
const mailer: AlertMailer = { send: async () => undefined };
/** Ce qui casserait une ligne de journal : contrôles, séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

async function loggedDetail(error: unknown, vars: Record<string, string> = env()): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  await createAlertNotifier({ config: readAlertEmailConfig(vars), mailer }).run({
    db,
    logger,
    now: () => new Date("2026-12-09T09:00:00Z"),
  });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  expect(line.endsWith(SUFFIX)).toBe(true);
  // Une seule ligne, rien d'invisible.
  expect(line).not.toMatch(UNSAFE);
  return line.slice(PREFIX.length, -SUFFIX.length);
}

/** Aucun morceau de `secret` d'au moins `min` unités. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("T14zb — safeMessage : caractères invisibles échappés comme le reste du journal", () => {
  it("ESC + bidi + contrôles + secret SMTP : secret masqué, caractères échappés visibles, une ligne, ≤ 500", async () => {
    const message = `auth\u001b[2K ${PASSWORD}\u202e refusée\u2066 pour ${USER}\u061c\u200e\u200f\u007f\u0085\u2069\nfin\u202a\u202b\u202c\u202d\u2067\u2068`;
    const detail = await loggedDetail(new Error(message));
    expect(detail).toBe(
      String.raw`Error: auth\u001b[2K ***\u202e refusée\u2066 pour ***\u061c\u200e\u200f\u007f\u0085\u2069 fin\u202a\u202b\u202c\u202d\u2067\u2068`,
    );
    expect(detail.length).toBeLessThanOrEqual(MAX);
    expectNoPiece(detail, PASSWORD);
    expectNoPiece(detail, USER);
  });

  it("même échappement que logValue (hors coupe et masquage)", async () => {
    const message = "a\u001bb\u202ec\u2066d\u061ce\u200ef\u200fg\u007fh\u0085i\u{1F950}j\\k";
    expect(await loggedDetail(new Error(message))).toBe(logValue(`Error: ${message}`, 1000));
  });

  it("moitié d'emoji isolée qui ne cache aucun identifiant : échappée (`\\ud800`), plus retirée", async () => {
    expect(await loggedDetail(new Error("x\ud800y \udc00 z"))).toBe(String.raw`Error: x\ud800y \udc00 z`);
  });

  it("moitié d'emoji glissée DANS le mot de passe, ESC et bidi autour : masqué comme en T14n, le reste échappé", async () => {
    for (let at = 1; at < PASSWORD.length; at++) {
      const piege = `${PASSWORD.slice(0, at)}\ud800${PASSWORD.slice(at)}`;
      const detail = await loggedDetail(new Error(`\u001b[31mauth ${piege}\u202e refusée`));
      expect(detail).toBe(String.raw`Error: \u001b[31mauth ***\u202e refusée`);
    }
  });

  it("barre oblique inverse dans le mot de passe : masqué AVANT l'échappement (jamais réécrit avec la barre doublée)", async () => {
    const password = "Zb\\7-smtp\\t14zb";
    const detail = await loggedDetail(new Error(`auth ${password}\u001b refusée`), env(password));
    expect(detail).toBe(String.raw`Error: auth ***\u001b refusée`);
    expectNoPiece(detail, password.replaceAll("\\", "\\\\"));
    expectNoPiece(detail, password);
  });

  it("identifiant que l'échappement ferait apparaître (`\\u001b` + suite) : masqué aussi", async () => {
    const password = "u001b-Smtp9zb";
    const detail = await loggedDetail(new Error("auth \u001b-Smtp9zb refusée"), env(password));
    expect(detail).not.toContain(password);
    expect(detail).toBe(String.raw`Error: auth \*** refusée`);
  });
});

describe("T14zb tour 2 — forme JSON des identifiants (valeur levée écrite en JSON)", () => {
  it.each([
    ["guillemet", 'Zb"7-smtp-quote'],
    ["barre oblique", "Zb\\7-smtp-back"],
    ["tabulation", "Zb\t7-smtp-tab"],
    ["ESC", "Zb\u001b7-smtp-esc"],
  ])("mot de passe avec %s, objet sans prototype levé : aucun morceau en clair", async (_name, password) => {
    const thrown = Object.assign(Object.create(null) as object, { msg: `auth ${password} pour ${USER}` });
    const detail = await loggedDetail(thrown, env(password));
    expect(detail).toBe('{"msg":"auth *** pour ***"}');
    expectNoPiece(detail, password);
    expectNoPiece(detail, JSON.stringify(password).slice(1, -1));
  });
});

describe("T14zb — safeMessage : coupe à 500 unités sans moitié d'échappement", () => {
  it.each([
    ["ESC", "\u001b", "\\u001b"],
    ["bidi U+202E", "\u202e", "\\u202e"],
    ["bidi U+2066", "\u2066", "\\u2066"],
    ["moitié d'emoji", "\udbff", "\\udbff"],
    ["barre oblique", "\\", "\\\\"],
    ["emoji", "\u{1F950}", "\u{1F950}"],
  ])("%s à chaque position autour de la 500e unité : entier ou absent", async (_name, raw, escaped) => {
    for (let pad = MAX - HEAD - 8; pad <= MAX - HEAD; pad++) {
      const detail = await loggedDetail(new Error(`${"x".repeat(pad)}${raw}${"y".repeat(50)}`));
      const room = MAX - HEAD - pad - escaped.length;
      expect(detail, `${pad}`).toBe(room >= 0 ? `Error: ${"x".repeat(pad)}${escaped}${"y".repeat(room)}` : `Error: ${"x".repeat(pad)}`);
      expect(detail.length).toBeLessThanOrEqual(MAX);
      // Nombre pair de barres obliques en fin : aucune barre orpheline.
      expect(/\\*$/u.exec(detail)![0].length % 2).toBe(0);
      expect(detail).not.toMatch(/\\u[0-9a-f]{0,3}$/u);
    }
  });

  it("suite de 1000 ESC : uniquement des `\\u001b` entiers, ≤ 500 unités", async () => {
    const detail = await loggedDetail(new Error("\u001b".repeat(1000)));
    expect(detail).toMatch(/^Error: (\\u001b)+$/u);
    expect(detail.length).toBe(HEAD + 6 * Math.floor((MAX - HEAD) / 6));
  });

  it("mot de passe derrière une longue suite d'ESC et de bidi, à cheval sur la limite : aucun morceau en clair", async () => {
    for (let count = 70; count <= 84; count++) {
      const message = `${"\u001b\u202e".repeat(Math.floor(count / 2))}${"\u001b".repeat(count % 2)}${PASSWORD} ${USER}${"z".repeat(100)}`;
      const detail = await loggedDetail(new Error(message));
      expect(detail.length).toBeLessThanOrEqual(MAX);
      expectNoPiece(detail, PASSWORD);
      expectNoPiece(detail, USER);
    }
  });

  it("mot de passe à cheval sur la limite, moitiés d'emoji glissées dedans et ESC devant : aucun morceau en clair", async () => {
    for (let pad = 460; pad <= 500; pad += 4) {
      const piege = `${PASSWORD.slice(0, 5)}\udc00${PASSWORD.slice(5)}`;
      const detail = await loggedDetail(new Error(`${"a".repeat(pad - 20)}${"\u001b".repeat(3)}${piege}${"b".repeat(80)}`));
      expect(detail.length).toBeLessThanOrEqual(MAX);
      expectNoPiece(detail, PASSWORD);
    }
  });
});
