/** Erreur dont le message peut être montré tel quel à la personne ou au modèle. */
export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Le jeton du compte n'est plus accepté : il faut reconnecter le compte. */
export class AuthExpiredError extends UserError {}

/** Panne passagère du réseau social : ne dit rien de la validité du jeton ni du contenu. */
export class UnavailableError extends UserError {}

/** Le réseau a peut-être publié : on ne doit pas réessayer sans vérifier. */
export class UncertainError extends UserError {}
