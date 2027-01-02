// T85a — requête annulée par la base (57014) : seule, ou cause de
// `QUERY_TIMEOUT` (délai de l'app). Partout où l'app décide d'après un code,
// les deux donnent la même décision, et jamais un succès.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hideQueryData } from "@/server/db/errors-without-data";
import { isDatabaseUnreachable } from "@/server/db/migration-state";
import { sessions } from "@/server/db/schema";
import { isDiskFullError } from "@/server/storage/free-space";
import { breakQueries, createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { safeErrorLabel } from "./safe-log";

const CANCELED = { code: "57014", severity: "ERROR" };
const FORMS = { "57014": CANCELED, QUERY_TIMEOUT: { code: "QUERY_TIMEOUT", cause: CANCELED } };

describe("T85a — les deux formes d'une requête annulée", () => {
  let f: AuthFixture;
  beforeAll(async () => {
    f = await createAuthFixture();
    hideQueryData(f.handle);
  });
  afterAll(() => f.close());
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it.each(Object.entries(FORMS))("%s : étiquette lisible ; ni « base injoignable », ni « disque plein »", (code, form) => {
    for (const error of [form, new Error("Failed query", { cause: form })]) {
      expect(safeErrorLabel(error)).toBe(code);
      expect(isDatabaseUnreachable(error)).toBe(false);
      expect(isDiskFullError(error)).toBe(false);
    }
  });

  it("connexion annulée à chacune de ses requêtes : même réponse pour les deux, jamais de succès", async () => {
    const seen: Record<string, string[]> = {};
    for (const [form, failure] of Object.entries(FORMS)) {
      const answers: string[] = (seen[form] = []);
      for (let at = 0; ; at++) {
        expect(at).toBeLessThan(40);
        await f.handle.db.delete(sessions);
        const down = breakQueries(f.handle, (_text, index) => index >= at, failure);
        const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: `203.0.113.${at}` });
        down.repair();
        if (down.hits === 0) {
          expect(result.ok).toBe(true);
          break;
        }
        expect(result.ok, `${form}, requête ${at}`).toBe(false);
        answers.push(result.ok ? "ok" : result.reason);
      }
      expect(answers.length).toBeGreaterThan(3);
    }
    expect(seen["57014"]).toEqual(seen.QUERY_TIMEOUT);
  });
});
