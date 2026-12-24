import { config } from './config.ts';
import { all, get, run, tx } from './db.ts';
import { AuthExpiredError, UnavailableError, UserError } from './errors.ts';
import { isPlatform, providers } from './providers/index.ts';
import { tiktokCreatorInfo } from './providers/tiktok.ts';
import type { PlatformName, Provider, Session } from './providers/types.ts';
import { decrypt, encrypt, newId, now, sign, verify } from './util.ts';

export interface AccountRow {
  id: string; profile_id: string; platform: PlatformName; external_id: string; username: string; avatar_url: string | null;
  access_token: string; refresh_token: string | null; expires_at: string | null; needs_reconnect: number;
  followers: number | null; last_sync_at: string | null; last_sync_error: string | null;
}

export const listProfiles = () => all<{ id: string; name: string }>('SELECT id, name FROM profiles ORDER BY created_at');

export function createProfile(name: string) {
  const id = newId('pro');
  run('INSERT INTO profiles VALUES (?, ?, ?)', id, name.trim(), now());
  return { id, name: name.trim() };
}
if (!listProfiles().length) createProfile('Ma marque');

export function requireProfile(id: string) {
  const profile = get<{ id: string; name: string }>('SELECT id, name FROM profiles WHERE id = ?', id);
  if (!profile) throw new UserError(`Profil inconnu : ${id}`, 404);
  return profile;
}

export function requireAccount(id: string): AccountRow {
  const account = get<AccountRow>('SELECT * FROM accounts WHERE id = ?', id);
  if (!account) throw new UserError(`Compte inconnu : ${id}`, 404);
  return account;
}

/** Vue sans aucun jeton, seule forme qui sort du serveur. */
export function listAccounts() {
  return all<AccountRow>('SELECT * FROM accounts ORDER BY platform, username').map((a) => ({
    id: a.id, profileId: a.profile_id, platform: a.platform, username: a.username, avatarUrl: a.avatar_url,
    followers: a.followers, needsReconnect: Boolean(a.needs_reconnect), lastSyncAt: a.last_sync_at, lastSyncError: a.last_sync_error,
    supports: {
      posts: true, stats: true, comments: Boolean(providers[a.platform].comments), messages: Boolean(providers[a.platform].conversations),
      audio: Boolean(providers[a.platform].searchAudio),
    },
  }));
}

export const listPlatforms = () =>
  Object.entries(providers).map(([name, p]) => ({ platform: name, label: p.label, configured: p.configured(), redirectUri: redirectUri(name) }));

const redirectUri = (platform: string) => `${config.publicUrl}/connect/${platform}/callback`;

export function connectUrl(platform: string, profileId: string): string {
  if (!isPlatform(platform)) throw new UserError(`Réseau inconnu : ${platform}`);
  requireProfile(profileId);
  if (!providers[platform].configured()) {
    throw new UserError(`${providers[platform].label} n'est pas encore configuré : ajoute ses identifiants d'application dans le fichier .env (voir README).`);
  }
  return `${config.publicUrl}/connect/${platform}?profile=${encodeURIComponent(profileId)}`;
}

export function authorizeUrl(platform: string, profileId: string): string {
  connectUrl(platform, profileId); // mêmes vérifications
  return providers[platform as PlatformName].authorizeUrl(sign('connect', { platform, profileId }, 600), redirectUri(platform));
}

export async function finishConnection(platform: string, code: string, state: string) {
  const claim = verify<{ platform: string; profileId: string }>('connect', state);
  if (!claim || claim.platform !== platform || !isPlatform(platform)) throw new UserError('Lien de connexion expiré. Recommence la connexion.');
  requireProfile(claim.profileId);
  const connected = await providers[platform].exchange(code, redirectUri(platform));
  tx(() => {
    for (const a of connected) {
      run(`INSERT INTO accounts (id, profile_id, platform, external_id, username, avatar_url, access_token, refresh_token, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (platform, external_id) DO UPDATE SET username = excluded.username, avatar_url = excluded.avatar_url,
             access_token = excluded.access_token, refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, needs_reconnect = 0`,
        newId('acc'), claim.profileId, platform, a.externalId, a.username, a.avatarUrl ?? null,
        encrypt(a.accessToken), a.refreshToken ? encrypt(a.refreshToken) : null, a.expiresAt ?? null, now());
    }
  });
  return connected.map((a) => a.username);
}

export function disconnectAccount(id: string) {
  requireAccount(id);
  const scheduled = get(`SELECT 1 FROM post_targets t JOIN posts p ON p.id = t.post_id WHERE t.account_id = ? AND p.status IN ('scheduled', 'publishing')`, id);
  if (scheduled) throw new UserError('Des posts sont programmés sur ce compte. Annule-les avant de le déconnecter.', 409);
  run('DELETE FROM accounts WHERE id = ?', id);
}

// TikTok change le jeton de renouvellement à chaque usage : jamais deux renouvellements en parallèle.
const refreshing = new Map<string, Promise<void>>();

async function refreshIfNeeded(account: AccountRow, provider: Provider) {
  if (!provider.refresh || !account.expires_at) return;
  if (Date.parse(account.expires_at) - Date.now() > (provider.refreshBeforeMs ?? 0)) return;
  let job = refreshing.get(account.id);
  if (!job) {
    job = provider.refresh(decrypt(account.access_token), account.refresh_token && decrypt(account.refresh_token)).then((t) => {
      run('UPDATE accounts SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = ?',
        encrypt(t.accessToken), t.refreshToken ? encrypt(t.refreshToken) : null, t.expiresAt ?? null, account.id);
    }).finally(() => refreshing.delete(account.id));
    refreshing.set(account.id, job);
  }
  try {
    await job;
  } catch (error) {
    if (Date.parse(account.expires_at) > Date.now()) return; // le jeton actuel marche encore
    if (error instanceof UnavailableError) throw error; // panne passagère : on réessaiera au prochain appel
    run('UPDATE accounts SET needs_reconnect = 1 WHERE id = ?', account.id);
    throw new AuthExpiredError(`La connexion à ${provider.label} a expiré. Reconnecte le compte ${account.username}.`);
  }
}

/** Exécute un appel réseau avec un jeton valide, et marque le compte s'il faut le reconnecter. */
export async function withAccount<T>(accountId: string, work: (provider: Provider, session: Session, account: AccountRow) => Promise<T>): Promise<T> {
  const provider = providers[requireAccount(accountId).platform];
  await refreshIfNeeded(requireAccount(accountId), provider);
  const account = requireAccount(accountId);
  try {
    return await work(provider, { externalId: account.external_id, username: account.username, token: decrypt(account.access_token) }, account);
  } catch (error) {
    if (error instanceof AuthExpiredError) run('UPDATE accounts SET needs_reconnect = 1 WHERE id = ?', accountId);
    throw error;
  }
}

export function tiktokOptions(accountId: string) {
  if (requireAccount(accountId).platform !== 'tiktok') throw new UserError("Ce compte n'est pas un compte TikTok.");
  return withAccount(accountId, (_p, session) => tiktokCreatorInfo(session));
}

export function searchAudio(accountId: string, query?: string, type: 'music' | 'original_sound' = 'music') {
  return withAccount(accountId, (provider, session) => {
    if (!provider.searchAudio) throw new UserError("La recherche de musique n'est disponible que pour Instagram connecté par Facebook.");
    return provider.searchAudio(session, query?.trim(), type);
  });
}
