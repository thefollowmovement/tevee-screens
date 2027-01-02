/** Logo « tevee » (pastille rose + nom). */
export function Logo({ tone = "dark" }: { tone?: "dark" | "light" }) {
  return (
    <span role="img" className="flex items-center gap-2.5" aria-label="tevee">
      <span aria-hidden="true" className="block h-5 w-8 rounded-md bg-rose" />
      <span
        aria-hidden="true"
        className={`text-2xl font-bold tracking-tight lowercase ${tone === "light" ? "text-creme" : "text-prune-noir"}`}
      >
        tevee
      </span>
    </span>
  );
}
