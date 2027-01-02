// QA T82 — délais du pilote. Sans base : une base muette (elle accepte la
// connexion et ne répond jamais) ne fait plus attendre sans fin une transaction.
// Avec un vrai PostgreSQL (TEST_POSTGRES_URL=postgres://…, base jetable) : file
// pleine, demande expirée jamais exécutée ensuite, reprise, worker non limité,
// valeurs écrites dans l'adresse.
import { randomUUID } from "node:crypto";
import net from "node:net";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "@/server/auth/better-auth";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { createAuthService } from "@/server/auth/session";
import { clients, users } from "./schema";
import { createDatabase, type DatabaseHandle } from "./client";

interface Pilote {
  options: { query_timeout: number; queue_timeout: number; max: number; connection: Record<string, unknown> };
  stats: { leased: number; waiting: number; connections: number };
}
const pilote = (handle: DatabaseHandle) => (handle.db as unknown as { $client: Pilote }).$client;
const echec = (travail: Promise<unknown>) => travail.then(() => null, (error: unknown) => error);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TROP_LONG = Symbol("attend encore");
const avant = (travail: Promise<unknown>, ms: number) => Promise.race([travail, pause(ms).then(() => TROP_LONG)]);

describe("QA T82 — base muette : la connexion s'ouvre, rien ne répond", () => {
  let serveur: net.Server;
  const prises = new Set<net.Socket>();
  let adresse: string;
  beforeAll(async () => {
    serveur = net.createServer((prise) => {
      prises.add(prise);
      prise.on("error", () => undefined).on("data", () => undefined);
    });
    await new Promise<void>((resolve) => serveur.listen(0, "127.0.0.1", resolve));
    adresse = `postgres://utilisateur:factice@127.0.0.1:${(serveur.address() as net.AddressInfo).port}/base`;
  });
  afterAll(async () => {
    prises.forEach((p) => p.destroy());
    await new Promise((resolve) => serveur.close(resolve));
  });
  /** Ferme d'abord les prises : le pilote attendrait sinon son délai de connexion. */
  const fermer = async (handle: DatabaseHandle) => {
    const fin = handle.close();
    prises.forEach((p) => p.destroy());
    await fin;
  };

  it("app web : transaction ET requête seule échouent au bout du délai, sans commencer", async () => {
    const handle = createDatabase(adresse, { queryTimeoutSeconds: 1 });
    let commencee = false;
    const debut = Date.now();
    const [transaction, requete] = await Promise.all([
      echec(handle.db.transaction(async () => void (commencee = true))),
      echec(handle.db.execute(sql`select 1`)),
    ]);
    expect(Date.now() - debut).toBeLessThan(5_000);
    expect(safeErrorLabel(transaction)).toBe("QUEUE_TIMEOUT");
    expect(safeErrorLabel(requete)).toMatch(/^(QUERY|QUEUE)_TIMEOUT$/);
    expect(commencee).toBe(false);
    expect(pilote(handle).stats.waiting).toBe(0);
    await fermer(handle);
  }, 20_000);

  it("worker (0) et script sans délai : attendent toujours", async () => {
    for (const [suite, queryTimeoutSeconds] of [["?query_timeout=1&queue_timeout=1", 0], ["", undefined]] as const) {
      const handle = createDatabase(`${adresse}${suite}`, { queryTimeoutSeconds });
      const attente = [echec(handle.db.transaction(async () => undefined)), echec(handle.db.execute(sql`select 1`))];
      expect(await avant(Promise.race(attente), 1_800)).toBe(TROP_LONG);
      expect(pilote(handle).stats.waiting).toBe(2);
      prises.forEach((p) => p.destroy());
      await fermer(handle);
      await Promise.all(attente);
    }
  }, 30_000);
});

const url = process.env.TEST_POSTGRES_URL;
describe.skipIf(!url)("QA T82 — vrai PostgreSQL (TEST_POSTGRES_URL)", () => {
  const table = sql.identifier(`qa_t82_${randomUUID().slice(0, 8)}`);
  const DELAI = 60_000;
  let direct: DatabaseHandle;
  let handle: DatabaseHandle | undefined;
  let liberer: (() => Promise<void>) | undefined;
  const avec = (suite: string) => `${url}${url!.includes("?") ? "&" : "?"}${suite}`;

  beforeAll(async () => {
    direct = createDatabase(url!);
    await direct.migrate();
    await direct.db.execute(sql`create table ${table} (v text not null)`);
  }, DELAI);
  afterAll(async () => {
    await direct?.db.execute(sql`drop table ${table}`);
    await direct?.close();
  }, DELAI);
  beforeEach(() => direct.db.execute(sql`truncate ${table}`).then(() => undefined));
  afterEach(async () => {
    await liberer?.();
    await handle?.close();
    handle = undefined;
  });

  /** Prend les dix connexions dans des transactions ouvertes qui ne font rien. */
  async function remplir(base: DatabaseHandle) {
    let ouvrir = () => {};
    const porte = new Promise<void>((resolve) => (ouvrir = resolve));
    let prises = 0;
    const occupees = Array.from({ length: pilote(base).options.max }, () =>
      base.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        prises++;
        await porte;
      }),
    );
    await expect.poll(() => prises, { timeout: 20_000 }).toBe(occupees.length);
    liberer = async () => {
      liberer = undefined;
      ouvrir();
      await Promise.all(occupees);
    };
  }
  const seule = (base: DatabaseHandle, v: string) => base.db.execute(sql`insert into ${table} values (${v})`).then(() => undefined);
  const transaction = (base: DatabaseHandle, v: string, debut?: () => void) =>
    base.db.transaction(async (tx) => {
      debut?.();
      await tx.execute(sql`insert into ${table} values (${v})`);
    });
  const lignes = async () => ([...((await direct.db.execute(sql`select v from ${table} order by v`)) as unknown as { v: string }[])]).map((r) => r.v);

  it("file pleine : cinquante demandes expirent toutes, aucune n'est exécutée après coup, puis cinquante passent", async () => {
    handle = createDatabase(url!, { queryTimeoutSeconds: 1 });
    await remplir(handle);
    let debuts = 0;
    const debut = Date.now();
    const vague = (nom: string) =>
      Array.from({ length: 50 }, (_, i) => echec(i % 2 ? seule(handle!, `${nom}${i}`) : transaction(handle!, `${nom}${i}`, () => debuts++)));
    const erreurs = await Promise.all(vague("perdue"));
    expect(Date.now() - debut).toBeLessThan(5_000);
    expect(new Set(erreurs.filter((_, i) => i % 2 === 0).map(safeErrorLabel))).toEqual(new Set(["QUEUE_TIMEOUT"]));
    for (const e of erreurs.filter((_, i) => i % 2 === 1)) expect(safeErrorLabel(e)).toMatch(/^(QUERY|QUEUE)_TIMEOUT$/);
    expect(pilote(handle).stats).toMatchObject({ leased: 10, waiting: 0 });
    await liberer!();
    await pause(500);
    expect(debuts).toBe(0);
    expect(await lignes()).toEqual([]);
    expect(await Promise.all(vague("ok"))).toEqual(Array(50).fill(null));
    expect(debuts).toBe(25);
    expect(await lignes()).toHaveLength(50);
    expect(pilote(handle).stats).toMatchObject({ leased: 0, waiting: 0 });
  }, DELAI);

  it("place libérée avant la fin du délai : la demande passe, une seule fois, et peut durer plus que le délai d'attente", async () => {
    handle = createDatabase(url!, { queryTimeoutSeconds: 1 });
    await remplir(handle);
    const longue = echec(
      handle.db.transaction(async (tx) => {
        await tx.execute(sql`insert into ${table} values ('longue')`);
        await pause(1_500);
        await tx.execute(sql`insert into ${table} values ('longue-fin')`);
      }),
    );
    const courte = echec(seule(handle, "courte"));
    await pause(500);
    expect(pilote(handle).stats.waiting).toBeGreaterThanOrEqual(1);
    await liberer!();
    expect(await Promise.all([longue, courte])).toEqual([null, null]);
    expect(await lignes()).toEqual(["courte", "longue", "longue-fin"]);
  }, DELAI);

  it("worker (0) : attend sa place plus longtemps que les délais de l'adresse, puis écrit ; requête longue non coupée", async () => {
    handle = createDatabase(avec("query_timeout=1&queue_timeout=1"), { queryTimeoutSeconds: 0 });
    await remplir(handle);
    const attente = Promise.all([echec(transaction(handle, "worker-t")), echec(seule(handle, "worker-s"))]);
    expect(await avant(attente, 2_500)).toBe(TROP_LONG);
    await liberer!();
    expect(await attente).toEqual([null, null]);
    expect(await lignes()).toEqual(["worker-s", "worker-t"]);
    expect(await echec(handle.db.execute(sql`select pg_sleep(1.6)`).then(() => undefined))).toBeNull();
  }, DELAI);

  it("délais de l'adresse : appliqués quand le code ne dit rien, et jamais envoyés au serveur comme réglage", async () => {
    handle = createDatabase(avec("query_timeout=1&queue_timeout=1"));
    expect(Object.keys(pilote(handle).options.connection)).not.toEqual(expect.arrayContaining(["query_timeout"]));
    expect(safeErrorLabel(await echec(handle.db.execute(sql`select pg_sleep(5)`).then(() => undefined)))).toBe("QUERY_TIMEOUT");
    await remplir(handle);
    expect(safeErrorLabel(await echec(transaction(handle, "perdue")))).toBe("QUEUE_TIMEOUT");
    await liberer!();
    await pause(300);
    expect(await lignes()).toEqual([]);
    await transaction(handle, "ok");
    expect(await lignes()).toEqual(["ok"]);
  }, DELAI);

  it("un seul des deux délais dans l'adresse : l'autre reste sans limite", async () => {
    handle = createDatabase(avec("query_timeout=1"));
    await remplir(handle);
    const attente = echec(transaction(handle, "attend"));
    expect(await avant(attente, 2_000)).toBe(TROP_LONG);
    await liberer!();
    expect(await attente).toBeNull();
    await handle.close();
    handle = createDatabase(avec("queue_timeout=1"));
    expect(await echec(handle.db.execute(sql`select pg_sleep(1.6)`).then(() => undefined))).toBeNull();
  }, DELAI);

  it("app web : sa valeur gagne sur celle de l'adresse", async () => {
    handle = createDatabase(avec("query_timeout=60&queue_timeout=60"), { queryTimeoutSeconds: 1 });
    await remplir(handle);
    expect(safeErrorLabel(await echec(transaction(handle, "perdue")))).toBe("QUEUE_TIMEOUT");
  }, DELAI);

  it("création d'un compte et connexion quand toutes les connexions sont prises : échec net, aucun compte ensuite, puis réussite", async () => {
    const tag = randomUUID().slice(0, 8);
    const email = `zoe-${tag}@example.com`;
    const [client] = await direct.db.insert(clients).values({ name: `Client ${tag}` }).returning();
    const [admin] = await direct.db.insert(users).values({ email: `admin-${tag}@example.com`, name: "Équipe", role: "admin" }).returning();
    handle = createDatabase(url!, { queryTimeoutSeconds: 1 });
    const service = createAuthService({ db: handle.db, auth: createAuth(handle.db, { baseURL: "http://localhost:3000" }) });
    const creer = () => service.createClientUser({ userId: admin!.id, role: "admin", clientId: null }, { clientId: client!.id, email, name: "Zoé" });
    await remplir(handle);
    const [creation, connexion] = await Promise.all([echec(creer()), service.signIn({ email, password: "peu-importe-qa-t82", ip: "203.0.113.9" })]);
    expect(safeErrorLabel(creation)).toBe("QUEUE_TIMEOUT");
    expect(connexion).toMatchObject({ ok: false, reason: "unavailable" });
    await liberer!();
    await pause(500);
    expect(await direct.db.select().from(users).where(eq(users.email, email))).toEqual([]);
    // Deux créations simultanées de la même adresse : une seule réussit, l'autre dit « déjà prise ».
    const deux = await Promise.all([echec(creer()), echec(creer())]);
    expect(deux.filter((e) => e === null)).toHaveLength(1);
    expect(deux.find((e) => e !== null)).toMatchObject({ messageRef: { key: "admin.error.emailTaken" } });
    expect(await direct.db.select().from(users).where(eq(users.email, email))).toHaveLength(1);
  }, DELAI);
});
