// T219 : adresses PostgreSQL correctes des tests T120 (lues comme voulu par
// le pilote postgres.js), partagées au lieu d'être recopiées.
// RÉSERVÉ AUX TESTS. Importé par src/server/db/database-url.t120.test.ts
// (ACCEPTEES_T120), src/server/db/database-url.t120.qa.test.ts
// (CORRECTES_T120_QA) et src/server/db/installation-reprises.t169.test.ts
// (ADRESSES_CORRECTES_T120 : les deux listes, qui doivent rester acceptées
// malgré la règle de T169). Avant T219, le test T169 en avait une copie à la
// main. Chaque test garde ses attentes ; seule la provenance des listes change.

/** Ce que le pilote doit lire dans l'adresse (vérifié par `toMatchObject`). */
export type LecturePilote = { host?: string[]; port?: number[]; user?: string; pass?: string; database?: string };

/** T120 (développeur) : `[nom, adresse]`, acceptée telle quelle. */
export const ACCEPTEES_T120: readonly [string, string][] = [
  ["simple", "postgres://gerant:Mdp42@db.example.com:5432/base"],
  ["postgresql://", "postgresql://gerant:Mdp42@db.example.com:5432/base"],
  ["# lu correctement par le pilote (guillemets dans .env.local)", "postgres://gerant:Mdp#42@db.example.com:5432/base"],
  ["# dans l'utilisateur, lu correctement", "postgres://ger#ant:Mdp42@db.example.com:5432/base"],
  ["#… après l'hôte", "postgres://gerant:Mdp42@db.example.com:5432/base#note"],
  ["?… après l'hôte", "postgres://gerant:Mdp42@db.example.com:5432/base?sslmode=require"],
  ["@ dans un paramètre", "postgres://gerant:Mdp42@db.example.com:5432/base?options=a@b"],
  ["@ dans un paramètre, sans utilisateur", "postgres://db.example.com:5432/base?options=a@b"],
  ["@ dans un paramètre, sans base", "postgres://db.example.com?application_name=a@b"],
  ["%23 encodé", "postgres://gerant:Mdp%2342@db.example.com:5432/base"],
  ["%3F et %2F encodés", "postgres://gerant:Mdp%3F4%2F2@db.example.com:5432/base"],
  ["@ dans le mot de passe (le dernier @ sépare)", "postgres://gerant:Mdp@42@db.example.com:5432/base"],
  ["plusieurs hôtes", "postgres://gerant:Mdp42@h1.example.com:5432,h2.example.com:5433/base"],
  ["plusieurs hôtes sans utilisateur", "postgres://h1.example.com:5432,h2.example.com/base"],
  ["sans mot de passe", "postgres://gerant@db.example.com/base"],
  ["sans utilisateur", "postgres://db.example.com:5432/base"],
  ["hôte seul", "postgres://localhost"],
  ["hôte et port seuls", "postgres://localhost:5432"],
  ["port vide", "postgres://localhost:/base"],
  ["IPv6 entre crochets", "postgres://gerant:Mdp42@[::1]:5432/base"],
  ["IPv6 sans crochets", "postgres://::1/base"],
  ["socket dans les paramètres", "postgres:///base?host=/var/run/postgresql"],
  ["socket encodée", "postgres://gerant@%2Fvar%2Frun%2Fpostgresql/base"],
  ["mot de passe vide", "postgres://gerant:@db.example.com/base"],
  ["deux-points dans le mot de passe", "postgres://gerant:Mdp:42@db.example.com/base"],
  ["= dans le mot de passe", "postgres://gerant:Mdp42=@db.example.com/base"],
];

/** T120 (QA) : adresses réelles correctes, `[nom, adresse, ce que lit le pilote]`. */
export const CORRECTES_T120_QA: readonly [string, string, LecturePilote][] = [
  ["sslmode", "postgres://tevee:abc@localhost:5432/tevee?sslmode=require", { host: ["localhost"], user: "tevee" }],
  ["plusieurs hôtes + target_session_attrs", "postgres://tevee:abc@h1.example.com,h2.example.com/tevee?target_session_attrs=read-write", { host: ["h1.example.com", "h2.example.com"], user: "tevee" }],
  ["IPv6 complète", "postgres://tevee:abc@[2001:db8::1]:5432/tevee", { host: ["2001:db8::1"], user: "tevee" }],
  ["deux IPv6", "postgres://tevee:abc@[2001:db8::1],[2001:db8::2]:5433/tevee", { host: ["2001:db8::1", "2001:db8::2"], port: [5432, 5433] }],
  ["socket, utilisateur seul", "postgres://tevee@/tevee?host=/var/run/postgresql", { host: ["/var/run/postgresql"], user: "tevee" }],
  ["socket, utilisateur et mot de passe", "postgres://tevee:abc@/tevee?host=/var/run/postgresql", { host: ["/var/run/postgresql"], user: "tevee", pass: "abc" }],
  ["options encodées", "postgres://tevee:abc@localhost/tevee?options=-c%20search_path%3Dpublic", { host: ["localhost"], pass: "abc" }],
  ["options non encodées", "postgres://tevee:abc@localhost/tevee?options=-c search_path=public", { host: ["localhost"], pass: "abc" }],
  ["sans mot de passe", "postgres://tevee@localhost/tevee", { host: ["localhost"], user: "tevee", pass: "" }],
  ["mot de passe vide", "postgres://tevee:@localhost/tevee", { host: ["localhost"], user: "tevee", pass: "" }],
  ["mot de passe sans utilisateur", "postgres://:abc@localhost/tevee", { host: ["localhost"], pass: "abc" }],
  ["base vide (barre finale)", "postgres://tevee:abc@localhost:5432/", { host: ["localhost"], database: "tevee" }],
  ["point d'interrogation final", "postgres://tevee:abc@localhost:5432/tevee?", { host: ["localhost"], database: "tevee" }],
  ["souligné dans l'hôte", "postgres://tevee:abc@db_1.example.com:5432/tevee", { host: ["db_1.example.com"] }],
  ["majuscules (hôte, utilisateur, base)", "postgres://Tevee:ABC@LOCALHOST/Tevee", { host: ["LOCALHOST"], user: "Tevee", database: "Tevee" }],
  ["@ et : dans application_name", "postgres://tevee:abc@localhost/tevee?application_name=x:y@z", { host: ["localhost"], user: "tevee" }],
  ["@ encodé dans le mot de passe", "postgres://tevee:abc%40def@localhost/tevee", { pass: "abc@def" }],
  ["points, tirets, tilde", "postgres://user.name:p-a_s.s~1@localhost/tevee", { user: "user.name", pass: "p-a_s.s~1" }],
  ["#… après l'hôte, avec : et @", "postgres://tevee:abc@localhost/tevee#note:x@y", { host: ["localhost"], database: "tevee" }],
  ["IPv4 sans utilisateur", "postgres://127.0.0.1:5432/tevee", { host: ["127.0.0.1"], port: [5432] }],
  ["IPv6 sans utilisateur", "postgres://[::1]/tevee", { host: ["::1"] }],
  ["espace dans le mot de passe", "postgres://tevee:ab cd@localhost/tevee", { host: ["localhost"], pass: "ab cd" }],
  ["@ dans le nom de base, sans utilisateur ni port", "postgres://localhost/base@2024", { host: ["localhost"], database: "base@2024" }],
  ["@ dans le nom de base, avec utilisateur", "postgres://tevee@localhost/base@2024", { user: "tevee", database: "base@2024" }],
];

/** Toutes les adresses correctes de T120 (les deux listes, dans cet ordre). */
export const ADRESSES_CORRECTES_T120: readonly string[] = [
  ...ACCEPTEES_T120.map(([, url]) => url),
  ...CORRECTES_T120_QA.map(([, url]) => url),
];
