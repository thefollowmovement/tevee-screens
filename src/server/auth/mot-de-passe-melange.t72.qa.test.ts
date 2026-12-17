// T72 (QA) : bons et faux mots de passe envoyés en même temps. La file « un
// changement à la fois » ne doit ni bloquer un autre compte, ni laisser passer
// plus de 5 essais faux.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import type { ChangePasswordResult, CurrentSession } from "./session";

const NEW = "nouveau-mot-de-passe-7";
let f: AuthFixture;
beforeEach(async () => void (f = await createAuthFixture()));
afterEach(async () => void (await f.close()));

const open = async (headers: Headers) => (await f.service.getSession(headers))!;
const change = (session: CurrentSession, current: string, next = NEW) =>
  f.service.changeOwnPassword(session, { current, next, confirm: next });
const wrong = (session: CurrentSession, i: number) => change(session, `essai-numero-${i}`, `autre-nouveau-mdp-${i}`);
const checkedWrong = (list: ChangePasswordResult[]) => list.filter((r) => !r.ok && r.reason === "refused" && r.field === "current").length;
const blocked = (r: ChangePasswordResult) => !r.ok && r.reason === "refused" && r.message.startsWith("Trop de tentatives");

describe("T72 (QA) : changements de mot de passe simultanés", () => {
  it("19 faux puis le bon, en même temps : 5 essais vérifiés, le bon est refusé, rien ne change", async () => {
    const session = await open(await f.login("a"));
    const results = await Promise.all([...Array.from({ length: 19 }, (_, i) => wrong(session, i)), change(session, PASSWORDS.a)]);
    expect(checkedWrong(results)).toBe(5);
    expect(results.filter(blocked)).toHaveLength(15);
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.90" })).toMatchObject({ ok: true });
  });

  it("4 erreurs, puis 2 bons et 18 faux mélangés : les bons réussissent, jamais plus de 5 faux vérifiés ensuite", async () => {
    const session = await open(await f.login("a"));
    for (let i = 0; i < 4; i++) expect(blocked(await wrong(session, i))).toBe(false);
    const good = [change(session, PASSWORDS.a), change(session, PASSWORDS.a)];
    const bad = Array.from({ length: 18 }, (_, i) => wrong(session, 10 + i));
    expect(await Promise.all(good)).toEqual([{ ok: true }, { ok: true }]);
    const results = await Promise.all(bad);
    expect(results.some((r) => r.ok)).toBe(false);
    expect(checkedWrong(results)).toBe(5);
    expect(blocked(await change(session, NEW, "encore-un-nouveau-mdp"))).toBe(true);
    expect(await f.service.signIn({ email: EMAILS.a, password: NEW, ip: "203.0.113.91" })).toMatchObject({ ok: true });
  });

  it("4 erreurs, puis bon, faux, bon ensemble : le faux ne bloque pas le second bon", async () => {
    const session = await open(await f.login("a"));
    for (let i = 0; i < 4; i++) await wrong(session, i);
    const [first, middle, last] = await Promise.all([change(session, PASSWORDS.a), wrong(session, 9), change(session, PASSWORDS.a)]);
    expect([first, last]).toEqual([{ ok: true }, { ok: true }]);
    expect(middle!.ok).toBe(false);
  });

  it("un autre commerçant n'est pas bloqué ; un second appareil du même compte partage le même compteur", async () => {
    const [a, phone, b] = [await open(await f.login("a")), await open(await f.login("a", "203.0.113.22")), await open(await f.login("b"))];
    const flood = Array.from({ length: 20 }, (_, i) => wrong(a, i));
    expect(await change(b, PASSWORDS.b)).toEqual({ ok: true });
    expect(checkedWrong(await Promise.all(flood))).toBe(5);
    expect(blocked(await change(phone, PASSWORDS.a))).toBe(true); // même compte, même compteur
  });
});
