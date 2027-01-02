// T143 : refus du seed sur une base PostgreSQL au texte exact, insécable
// comprise (seed.qa ne vérifie que « Refusé »). Adresse locale fermée (port 1) :
// le refus tombe avant toute connexion.
import { afterEach, describe, expect, it, vi } from "vitest";
import { seed } from "./seed";

const REFUS =
  "Refusé\u00a0: DATABASE_URL ne désigne pas une base PGlite. Les données de démonstration ne vont jamais dans une vraie base sans le drapeau --force-postgres.";

describe("seed sans --force-postgres : refus au texte exact", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["postgres://demo:demo@127.0.0.1:1/tevee", "postgresql://demo@127.0.0.1:1/tevee"])("seed(%s)", async (url) => {
    const e = await seed(url).then(() => null, (error: unknown) => error);
    expect((e as Error).message).toBe(REFUS);
  });

  it("seed() lit DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://demo:demo@127.0.0.1:1/tevee");
    await expect(seed()).rejects.toThrow(new Error(REFUS));
    const e = await seed(undefined, { forcePostgres: false }).then(() => null, (error: unknown) => error);
    expect((e as Error).message).toBe(REFUS);
  });
});
