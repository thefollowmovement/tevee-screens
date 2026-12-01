// Identifiants factices acceptés par défaut par le Xibo simulé (T14e) : une
// seule source pour `startMockXibo()`, `npm run mock:xibo` et les tests. Ce
// sont les mêmes valeurs que `.env.example` (un test le vérifie). Le secret
// respecte la longueur minimale exigée depuis T14c (`XIBO_SECRET_MIN_LENGTH`).
// Valeurs factices, jamais un vrai secret.
export const MOCK_XIBO_CLIENT_ID = "exemple";
export const MOCK_XIBO_CLIENT_SECRET = "secret-factice-01";
