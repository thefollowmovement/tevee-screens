// T202 (QA) : parcours complet avec le VRAI script `npm run create-admin`
// (scripts/create-admin.ts lancé par tsx, base PGlite sur disque) :
// invitation d'un membre de l'équipe → e-mail envoyé par le worker → la
// personne n'a pas encore choisi son mot de passe → Mehdi lance create-admin →
// l'invitation est fermée en base, le lien reçu répond « remplacée », le
// formulaire est refusé, le worker ne la passe jamais en « échec », la page
// Équipe dit « annulée », la connexion marche avec le mot de passe de
// create-admin. Le script relancé ne change plus rien à l'invitation.
// L'invitation d'un commerçant dans la même base n'est pas touchée.
// Aucune date fixe : décalages relatifs à l'horloge (règle T38).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { clients, invitations, serviceState, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuth } from "./better-auth";
import { createInvitationService } from "./invitations";
import { LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";
import { createTeamService } from "./team";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const SPAWN_TIMEOUT = 150_000;
const SECRET = "secret-de-test-t202-qa-script-0123456789abcdef";
const OWNER_PASSWORD = "Mot-de-passe-Mehdi-QA-T202";
const CLI_PASSWORD = "Pose-par-le-vrai-script-T202";
const PAGE_PASSWORD = "Choisi-sur-la-page-QA-T202";
const NINA = "nina@tevee.example.com";
const HOUR = 3_600_000;
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("T202 QA — npm run create-admin (script réel) sur un membre invité", () => {
  let dir: string;
  let url: string;
  let ownerId: string;
  let ninaId: string;
  let ninaInvitation: string;
  let shopInvitation: string;
  let token: string;

  function runScript(args: string[], input = "") {
    const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: url },
      encoding: "utf8",
      input,
      timeout: SPAWN_TIMEOUT,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  }

  async function withDb<T>(work: (h: DatabaseHandle) => Promise<T>): Promise<T> {
    const h = createDatabase(url);
    try {
      return await work(h);
    } finally {
      await h.close();
    }
  }

  const services = (h: DatabaseHandle) => {
    const auth = createAuth(h.db, { baseURL: "http://localhost:3000" });
    return {
      auth,
      team: createTeamService({ db: h.db, auth, secret: SECRET }),
      links: createInvitationService({ db: h.db, auth, secret: SECRET }),
      session: createAuthService({ db: h.db, auth, limiter: new LoginRateLimiter() }),
    };
  };
  const owner = () => ({ userId: ownerId, role: "admin" as const, clientId: null });

  async function runWorker(h: DatabaseHandle, offsetMs = 0) {
    const sent: AlertMail[] = [];
    const result = await createInvitationSender({
      config: smtpConfig,
      mailer: {
        async send(mail: AlertMail) {
          sent.push(mail);
          return { rejected: [] };
        },
      },
      appUrl: "http://localhost:3000",
      secret: SECRET,
    }).run({ db: h.db, logger: quiet, now: () => new Date(Date.now() + offsetMs) });
    return { sent, result };
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t202qa-"));
    url = `pglite:${path.join(dir, "base")}`;
    await withDb(async (h) => {
      await h.migrate();
      const [me] = await h.db.insert(users).values({ email: "mehdi@tevee.example.com", name: "Mehdi", role: "admin" }).returning();
      ownerId = me!.id;
      const { auth, team, links } = services(h);
      await storePasswordHash(h.db, ownerId, await hashPassword(auth, OWNER_PASSWORD));
      await h.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
      const [shop] = await h.db.insert(clients).values({ name: "Le Comptoir", city: "Paris" }).returning();
      const invited = await team.inviteMember(owner(), { email: NINA, name: "Nina" });
      ninaId = invited.user.id;
      ninaInvitation = invited.invitationId;
      const { sent } = await runWorker(h);
      expect(sent.map((m) => m.to)).toEqual([[NINA]]);
      token = /\/invitation#([A-Za-z0-9_-]{43})/.exec(sent[0]!.text)![1]!;
      // Nina a ouvert la page : lien valide, texte de l'équipe.
      expect(await links.readLink(token)).toEqual({ state: "valide", name: "Nina", email: NINA, locale: "fr", team: true });
      // Une invitation de commerçant, encore en file, dans la même base.
      shopInvitation = (await links.createInvitation(owner(), { clientId: shop!.id, email: "lea@comptoir.example.com", name: "Léa" })).invitationId;
    });
  }, 180_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it(
    "create-admin (mot de passe tapé deux fois à l'invite) ferme l'invitation ; lien « remplacée », formulaire refusé, pas d'« échec », « annulée », connexion",
    async () => {
      const shopBefore = await withDb(async (h) => (await h.db.select().from(invitations).where(eq(invitations.id, shopInvitation)))[0]!);
      const r = runScript(["--email", NINA], `${CLI_PASSWORD}\n${CLI_PASSWORD}\n`);
      expect(r.out).toContain(`Le compte ${NINA} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.`);
      expect(r.status).toBe(0);
      expect(r.out).not.toContain(CLI_PASSWORD);

      await withDb(async (h) => {
        const { team, links, session } = services(h);
        const [inv] = await h.db.select().from(invitations).where(eq(invitations.id, ninaInvitation));
        expect(inv).toMatchObject({ usedAt: null, linkCiphertext: null, emailStatus: "sent" });
        expect(inv!.replacedAt).not.toBeNull();
        expect(await links.readLink(token)).toEqual({ state: "remplacee" });
        expect(await links.acceptInvitation({ token, password: PAGE_PASSWORD, confirm: PAGE_PASSWORD })).toEqual({ ok: false, reason: "remplacee" });
        // Worker maintenant : seule Léa part. Puis 73 h plus tard (lien expiré) : Nina n'est pas passée en « échec ».
        const { sent: shopSent } = await runWorker(h);
        expect(shopSent.map((m) => m.to)).toEqual([["lea@comptoir.example.com"]]);
        const { sent } = await runWorker(h, 73 * HOUR);
        expect(sent).toEqual([]);
        const [again] = await h.db.select().from(invitations).where(eq(invitations.id, ninaInvitation));
        expect(again).toEqual(inv);
        const [shopAfter] = await h.db.select().from(invitations).where(eq(invitations.id, shopInvitation));
        expect(shopAfter).toMatchObject({ replacedAt: null, usedAt: null, emailStatus: "sent" });
        expect(shopAfter!.tokenHash).toBe(shopBefore.tokenHash);
        const nina = (await team.listMembers(owner())).find((m) => m.id === ninaId)!;
        expect(nina).toMatchObject({ hasPassword: true, invitation: { id: ninaInvitation, state: "annulee", error: null, stale: false } });
        expect(await session.signIn({ email: NINA, password: CLI_PASSWORD, ip: "192.0.2.10" })).toMatchObject({ ok: true, home: "/admin" });
        expect(await session.signIn({ email: NINA, password: PAGE_PASSWORD, ip: "192.0.2.11" })).toMatchObject({ ok: false });
      });

      // Relancé : l'invitation ne bouge plus.
      const before = await withDb(async (h) => (await h.db.select().from(invitations).where(eq(invitations.id, ninaInvitation)))[0]!);
      const second = runScript(["--email", NINA, "--password", `${CLI_PASSWORD}-2`]);
      expect(second.status).toBe(0);
      await withDb(async (h) => {
        expect((await h.db.select().from(invitations).where(eq(invitations.id, ninaInvitation)))[0]).toEqual(before);
        expect(await services(h).session.signIn({ email: NINA, password: `${CLI_PASSWORD}-2`, ip: "192.0.2.12" })).toMatchObject({ ok: true });
      });
    },
    3 * SPAWN_TIMEOUT,
  );
});
