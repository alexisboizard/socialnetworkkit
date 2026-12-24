import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { all, get, run, tx } from './db.ts';
import { UserError } from './errors.ts';
import { newId, newSecret, now, sha256, sign, verify } from './util.ts';
import { consentPage } from './pages.ts';

const ACCESS_TTL = 3600;
const REFRESH_TTL = 90 * 86400;
const KEY_TTL = 365 * 86400;
const seconds = () => Math.floor(Date.now() / 1000);

interface TokenRow { hash: string; kind: string; grant_id: string; client_id: string; name: string; scope: string; expires_at: number }

function store(kind: string, grantId: string, clientId: string, name: string, scope: string, ttl: number): string {
  const token = `snk_${newSecret()}`;
  run('INSERT INTO tokens (hash, kind, grant_id, client_id, name, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    sha256(token), kind, grantId, clientId, name, scope, now(), seconds() + ttl);
  return token;
}

function issue(grantId: string, client: OAuthClientInformationFull, scope: string): OAuthTokens {
  const name = client.client_name ?? 'Client sans nom';
  return {
    access_token: store('access', grantId, client.client_id, name, scope, ACCESS_TTL),
    refresh_token: store('refresh', grantId, client.client_id, name, scope, REFRESH_TTL),
    token_type: 'bearer', expires_in: ACCESS_TTL, scope,
  };
}

interface ConsentRequest { clientId: string; redirectUri: string; challenge: string; state?: string }

export const oauthProvider: OAuthServerProvider = {
  clientsStore: {
    getClient: (id) => {
      const row = get<{ data: string }>('SELECT data FROM oauth_clients WHERE id = ?', id);
      // Sans cela, un assistant enregistré avec un secret serait coupé au bout de 30 jours ; l'accès se retire dans Connexions.
      return row && { ...JSON.parse(row.data), client_secret_expires_at: 0 };
    },
    registerClient: (client) => {
      const full = client as OAuthClientInformationFull; // le SDK a déjà ajouté client_id
      run('INSERT INTO oauth_clients VALUES (?, ?, ?)', full.client_id, JSON.stringify(full), now());
      return full;
    },
  },

  async authorize(client, params, res) {
    const request: ConsentRequest = { clientId: client.client_id, redirectUri: params.redirectUri, challenge: params.codeChallenge, state: params.state };
    res.type('html').send(consentPage({
      name: client.client_name ?? 'Une application', destination: params.redirectUri,
      request: sign('consent', request, 600), signedIn: Boolean(res.locals.signedIn),
    }));
  },

  async challengeForAuthorizationCode(client, code) {
    const row = get<{ challenge: string }>('SELECT challenge FROM oauth_codes WHERE hash = ? AND client_id = ? AND expires_at > ?', sha256(code), client.client_id, seconds());
    if (!row) throw new InvalidGrantError('Code invalide ou expiré');
    return row.challenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    return tx(() => {
      const row = get<{ redirect_uri: string; scope: string }>(
        'DELETE FROM oauth_codes WHERE hash = ? AND client_id = ? AND expires_at > ? RETURNING redirect_uri, scope', sha256(code), client.client_id, seconds());
      if (!row || (redirectUri && redirectUri !== row.redirect_uri)) throw new InvalidGrantError('Code invalide ou expiré');
      return issue(newId('grant'), client, row.scope);
    });
  },

  async exchangeRefreshToken(client, refreshToken) {
    return tx(() => {
      const row = get<TokenRow>(`DELETE FROM tokens WHERE hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > ? RETURNING *`,
        sha256(refreshToken), client.client_id, seconds());
      if (!row) throw new InvalidGrantError('Jeton de renouvellement invalide ou expiré');
      return issue(row.grant_id, client, row.scope);
    });
  },

  async verifyAccessToken(token) {
    const row = get<TokenRow>(`SELECT * FROM tokens WHERE hash = ? AND kind IN ('access', 'key')`, sha256(token));
    if (!row || row.expires_at < seconds()) throw new InvalidTokenError('Jeton invalide ou expiré');
    run('UPDATE tokens SET last_used_at = ? WHERE hash = ?', now(), row.hash);
    return { token, clientId: row.client_id, scopes: row.scope.split(' '), expiresAt: row.expires_at, extra: { name: row.name } };
  },

  async revokeToken(client, { token }) {
    run('DELETE FROM tokens WHERE grant_id IN (SELECT grant_id FROM tokens WHERE hash = ? AND client_id = ?)', sha256(token), client.client_id);
  },
};

/** Suite du consentement : renvoie l'adresse vers laquelle rediriger. */
export function answerConsent(signed: string, decision: string, access: string): string {
  const request = verify<ConsentRequest>('consent', signed);
  if (!request) throw new UserError("Cette demande d'accès a expiré. Relance la connexion depuis ton assistant.");
  const url = new URL(request.redirectUri);
  if (request.state) url.searchParams.set('state', request.state);
  if (decision !== 'allow') {
    url.searchParams.set('error', 'access_denied');
    return url.href;
  }
  const code = newSecret();
  run('INSERT INTO oauth_codes VALUES (?, ?, ?, ?, ?, ?)', sha256(code), request.clientId, request.redirectUri, request.challenge,
    access === 'read' ? 'read' : 'read write', seconds() + 300);
  url.searchParams.set('code', code);
  return url.href;
}

export function createApiKey(name: string, canWrite: boolean) {
  return { name, key: store('key', newId('grant'), 'api-key', name, canWrite ? 'read write' : 'read', KEY_TTL) };
}

/** Un accès par assistant ou clé, quel que soit le nombre de jetons émis. */
export const listGrants = () => all<any>(`SELECT grant_id AS id, name, client_id = 'api-key' AS isKey, scope, MIN(created_at) AS createdAt, MAX(last_used_at) AS lastUsedAt, MAX(expires_at) AS expires
  FROM tokens WHERE expires_at > ? GROUP BY grant_id ORDER BY createdAt DESC`, seconds())
  .map(({ expires, scope, isKey, ...g }) => ({ ...g, isKey: Boolean(isKey), canWrite: scope.includes('write'), expiresAt: new Date(expires * 1000).toISOString() }));

export const revokeGrant = (id: string) => run('DELETE FROM tokens WHERE grant_id = ?', id);

export function cleanExpired() {
  run('DELETE FROM tokens WHERE expires_at < ?', seconds());
  run('DELETE FROM oauth_codes WHERE expires_at < ?', seconds());
  // Clients enregistrés mais jamais autorisés.
  run(`DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM tokens)`, new Date(Date.now() - 86400_000).toISOString());
}
