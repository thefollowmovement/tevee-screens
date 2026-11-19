export default function Home() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-8 bg-fond px-6 py-16 text-prune-noir">
      <div className="flex items-center gap-3" aria-label="tevee">
        <span aria-hidden="true" className="block h-7 w-11 rounded-lg bg-rose" />
        <span className="text-3xl font-bold tracking-tight lowercase">tevee</span>
      </div>
      <div className="flex flex-col items-center gap-3 text-center">
        <h1 className="text-4xl font-bold tracking-tight text-prune sm:text-5xl">
          Tevee Screens
        </h1>
        <p className="max-w-md text-lg text-prune/80">
          Interface de gestion des écrans — en construction
        </p>
      </div>
    </main>
  );
}
