import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, resolveDatabaseTarget, type DatabaseHandle } from "./client";
import { appMeta } from "./schema";

describe("resolveDatabaseTarget", () => {
  it("utilise PGlite en mémoire quand DATABASE_URL est absente ou vide", () => {
    expect(resolveDatabaseTarget(undefined)).toEqual({ kind: "pglite", dataDir: null });
    expect(resolveDatabaseTarget("")).toEqual({ kind: "pglite", dataDir: null });
    expect(resolveDatabaseTarget("pglite:memory")).toEqual({ kind: "pglite", dataDir: null });
    expect(resolveDatabaseTarget("pglite:")).toEqual({ kind: "pglite", dataDir: null });
  });

  it("utilise PGlite sur disque avec pglite:<dossier>", () => {
    expect(resolveDatabaseTarget("pglite:./.pglite/dev")).toEqual({
      kind: "pglite",
      dataDir: "./.pglite/dev",
    });
  });

  it("utilise PostgreSQL pour toute autre URL", () => {
    expect(resolveDatabaseTarget("postgres://user:pass@localhost:5432/tevee")).toEqual({
      kind: "postgres",
      url: "postgres://user:pass@localhost:5432/tevee",
    });
  });
});

describe("base PGlite en mémoire", () => {
  let handle: DatabaseHandle | undefined;

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("applique le schéma puis écrit et relit une ligne de app_meta", async () => {
    handle = createDatabase("pglite:memory", { vierge: true });
    await handle.migrate();
    const { db } = handle;

    await db.insert(appMeta).values({ key: "schema_version", value: "1" });
    const rows = await db.select().from(appMeta).where(eq(appMeta.key, "schema_version"));

    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe("1");
    expect(rows[0]?.updatedAt).toBeInstanceOf(Date);

    await db
      .update(appMeta)
      .set({ value: "2" })
      .where(eq(appMeta.key, "schema_version"));
    const [updated] = await db.select().from(appMeta);
    expect(updated?.value).toBe("2");
  });

  it("démarre vide à chaque création (bases isolées)", async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
    const rows = await handle.db.select().from(appMeta);
    expect(rows).toEqual([]);
  });
});
