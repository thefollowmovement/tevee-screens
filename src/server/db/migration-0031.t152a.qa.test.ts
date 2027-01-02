// QA T152a : migration 0031 (invitations de l'équipe Tevee) sur une base qui
// contient déjà des invitations de commerçants (en attente, acceptée,
// remplacée, expirée) : lignes intactes, notées « client » ; une invitation
// en attente d'avant la migration s'ouvre et s'accepte toujours ; la base
// refuse ensuite toute invitation incohérente avec son compte. Migration
// rejouée sans effet. Aucune date fixe (intervalles relatifs à now()).
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, expect, it } from "vitest";
import { createAuth } from "@/server/auth/better-auth";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { createInvitationService } from "@/server/auth/invitations";
import type { Database } from "@/server/db";
import { MIGRATIONS_FOLDER } from "./client";

const dirs: string[] = [];
const pgs: PGlite[] = [];
afterEach(async () => {
  for (const c of pgs.splice(0)) await c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Copie des migrations, journal coupé après `last` (ex. « 0030 »). */
function folderUpTo(last: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "t152a-mig-"));
  dirs.push(root);
  const copy = path.join(root, "migrations");
  cpSync(MIGRATIONS_FOLDER, copy, { recursive: true });
  const file = path.join(copy, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.filter((e) => e.tag.slice(0, 4) <= last);
  writeFileSync(file, JSON.stringify(journal));
  return copy;
}

const TOKEN = `${"Q".repeat(30)}${"0".repeat(13)}`;
const REMPLIR = `
  INSERT INTO clients (id, name) VALUES ('ca', 'Le Comptoir'), ('cb', 'Boulangerie Martin');
  INSERT INTO users (id, email, name, role, client_id) VALUES
    ('adm', 'admin@tevee.example.com', 'Admin', 'admin', NULL),
    ('ua', 'lea@comptoir.example.com', 'Léa', 'client', 'ca'),
    ('ub', 'paul@martin.example.com', 'Paul', 'client', 'cb'),
    ('uc', 'zoe@comptoir.example.com', 'Zoé', 'client', 'ca');
  INSERT INTO invitations (id, user_id, client_id, token_hash, expires_at, used_at, replaced_at, email_status) VALUES
    ('i-attente', 'ua', 'ca', '${hashInvitationToken(TOKEN)}', now() + interval '72 hours', NULL, NULL, 'sent'),
    ('i-remplacee', 'ua', 'ca', 'h-remplacee', now() + interval '70 hours', NULL, now(), 'sent'),
    ('i-acceptee', 'ub', 'cb', 'h-acceptee', now() + interval '10 hours', now(), NULL, 'sent'),
    ('i-expiree', 'uc', 'ca', 'h-expiree', now() - interval '1 hour', NULL, NULL, 'failed');`;

it("base avec des invitations de commerçants : lignes intactes (rôle « client »), lien encore utilisable, incohérences refusées", async () => {
  const pg = new PGlite();
  pgs.push(pg);
  const db = drizzle({ client: pg });
  await migrate(db, { migrationsFolder: folderUpTo("0030") });
  await pg.exec(REMPLIR);
  const lignes = async () => (await pg.query<Record<string, unknown>>("SELECT * FROM invitations ORDER BY id")).rows;
  const avant = await lignes();
  expect(avant).toHaveLength(4);

  const upTo0031 = folderUpTo("0031");
  await migrate(db, { migrationsFolder: upTo0031 });
  await migrate(db, { migrationsFolder: upTo0031 });
  const apres = await lignes();
  expect(apres).toEqual(avant.map((row) => ({ ...row, user_role: "client" })));

  // Le lien en attente d'avant la migration s'ouvre et s'accepte.
  const service = createInvitationService({
    db: db as unknown as Database,
    auth: createAuth(db as unknown as Database, { baseURL: "http://localhost:3000" }),
    secret: "secret-de-test-qa-migration-t152a-0123456789",
  });
  expect(await service.readLink(TOKEN)).toEqual({ state: "valide", name: "Léa", email: "lea@comptoir.example.com", locale: "fr" });
  const password = "Choisi-apres-la-migration-42";
  expect(await service.acceptInvitation({ token: TOKEN, password, confirm: password })).toMatchObject({ ok: true, userId: "ua" });

  // La base refuse désormais une invitation incohérente avec son compte…
  const refuse = async (values: string) => {
    await expect(
      pg.query(`INSERT INTO invitations (id, user_id, client_id, user_role, token_hash, expires_at) VALUES ${values}`),
    ).rejects.toThrow();
  };
  await refuse(`('x1', 'ua', NULL, 'client', 'h-x1', now() + interval '1 hour')`);
  await refuse(`('x2', 'ua', 'cb', 'client', 'h-x2', now() + interval '1 hour')`);
  await refuse(`('x3', 'adm', 'ca', 'admin', 'h-x3', now() + interval '1 hour')`);
  await refuse(`('x4', 'adm', NULL, 'client', 'h-x4', now() + interval '1 hour')`);
  await refuse(`('x5', 'ua', NULL, 'admin', 'h-x5', now() + interval '1 hour')`);
  // … et le rôle par défaut (« client ») ne laisse pas passer une invitation sans client.
  await expect(pg.query(`INSERT INTO invitations (id, user_id, token_hash, expires_at) VALUES ('x6', 'adm', 'h-x6', now())`)).rejects.toThrow();
  // Une invitation d'équipe cohérente passe.
  await pg.query(`INSERT INTO invitations (id, user_id, client_id, user_role, token_hash, expires_at) VALUES ('ok', 'adm', NULL, 'admin', 'h-ok', now() + interval '1 hour')`);
  // Un compte invité ne change ni de client ni de rôle en douce.
  await expect(pg.query(`UPDATE users SET client_id = 'cb' WHERE id = 'uc'`)).rejects.toThrow();
  await expect(pg.query(`UPDATE users SET role = 'client', client_id = 'ca' WHERE id = 'adm'`)).rejects.toThrow();
  // Un commerçant sans invitation, lui, n'est pas gêné par les nouvelles contraintes.
  await pg.query(`INSERT INTO users (id, email, name, role, client_id) VALUES ('ud', 'sans-invitation@comptoir.example.com', 'Sans', 'client', 'ca')`);
  await pg.query(`UPDATE users SET name = 'Sans invitation' WHERE id = 'ud'`);
  expect((await pg.query("SELECT count(*)::int AS n FROM invitations")).rows).toEqual([{ n: 5 }]);
});
