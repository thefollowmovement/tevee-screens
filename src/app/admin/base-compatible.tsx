// T14zd : la base gêne la recherche de la médiathèque (version, encodage,
// réglage de langue). Sur /admin seulement, équipe Tevee hors espace ; rien si
// tout va bien ou si la lecture a échoué.
import type { Locale } from "@/i18n";
import { adminTranslator } from "@/i18n/admin";
import type { DatabaseProblem } from "@/server/auth";

function problemText(locale: Locale, problem: DatabaseProblem): string {
  const t = adminTranslator(locale);
  switch (problem.kind) {
    case "version":
      return problem.version === null
        ? t("admin.database.versionUnknown")
        : t("admin.database.version", { version: problem.version });
    case "encoding":
      return problem.encoding === null
        ? t("admin.database.encodingUnknown")
        : t("admin.database.encoding", { encoding: problem.encoding });
    case "uppercase":
      // T97a : variable de gabarit `ctype` gardée (textes fr et en inchangés).
      if (problem.setting !== null) return t("admin.database.uppercase", { ctype: problem.setting });
      // T14zg : la locale builtin ne vaut jamais POSIX, seul C pose problème.
      return t(problem.provider === "builtin" ? "admin.database.uppercaseUnknownBuiltin" : "admin.database.uppercaseUnknown");
  }
}

export function BaseCompatible({ problems, locale }: { problems: DatabaseProblem[]; locale: Locale }) {
  if (problems.length === 0) return null;
  const t = adminTranslator(locale);
  return (
    <section aria-label={t("admin.database.region")} data-testid="base-incompatible">
      <div role="alert" className="flex w-full flex-col gap-1 rounded-2xl border border-[#F6C4BE] bg-[#FDE7E4] px-5 py-4 text-base text-[#8F1A10]">
        <p className="font-bold">{t("admin.database.title")}</p>
        <ul className="list-disc pl-5">
          {problems.map((problem) => (
            <li key={problem.kind}>{problemText(locale, problem)}</li>
          ))}
        </ul>
        <p>{t("admin.database.help")}</p>
      </div>
    </section>
  );
}
