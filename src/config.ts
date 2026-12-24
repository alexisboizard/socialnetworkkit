import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const env = process.env;

function required(name: string, minLength: number): string {
  const value = env[name] ?? '';
  if (value.length < minLength) {
    throw new Error(`${name} doit être défini (${minLength} caractères minimum). Voir .env.example.`);
  }
  return value;
}

/** Une ligne vide dans .env vaut « non renseigné ». */
function number(name: string, fallback: number, min: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isFinite(value) || value < min) throw new Error(`${name} doit être un nombre d'au moins ${min}. Voir .env.example.`);
  return value;
}

const dataDir = resolve(env.DATA_DIR || 'data');
const port = number('PORT', 3000, 1);
const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
if (!/^https?:\/\/[^/]+$/.test(publicUrl) || !URL.canParse(publicUrl)) throw new Error('PUBLIC_URL doit être une adresse complète sans chemin, comme https://social.example.com.');

export const config = {
  port,
  /** Adresse publique, sans barre finale. Les réseaux y téléchargent les médias. */
  publicUrl,
  adminPassword: required('ADMIN_PASSWORD', 12),
  appSecret: required('APP_SECRET', 32),
  dataDir,
  mediaDir: join(dataDir, 'media'),
  timezone: env.TIMEZONE || 'Europe/Paris',
  maxUploadBytes: number('MAX_UPLOAD_MB', 500, 1) * 1024 * 1024,
  syncMinutes: number('SYNC_MINUTES', 30, 1),
  trustProxy: number('TRUST_PROXY', 1, 0),
  graphVersion: env.META_GRAPH_VERSION || 'v27.0',
  instagram: {
    id: env.INSTAGRAM_APP_ID ?? '',
    secret: env.INSTAGRAM_APP_SECRET ?? '',
    /** Présent : Instagram passe par la connexion Facebook, avec les identifiants de l'application Meta. */
    loginConfigId: env.INSTAGRAM_LOGIN_CONFIG_ID ?? '',
  },
  facebook: {
    id: env.FACEBOOK_APP_ID ?? '',
    secret: env.FACEBOOK_APP_SECRET ?? '',
    loginConfigId: env.FACEBOOK_LOGIN_CONFIG_ID ?? '',
  },
  tiktok: { id: env.TIKTOK_CLIENT_KEY ?? '', secret: env.TIKTOK_CLIENT_SECRET ?? '' },
  /** Surchargées par les tests pour parler à de faux serveurs. */
  urls: {
    instagramGraph: env.INSTAGRAM_GRAPH_URL ?? 'https://graph.instagram.com',
    instagramApi: env.INSTAGRAM_API_URL ?? 'https://api.instagram.com',
    facebookGraph: env.FACEBOOK_GRAPH_URL ?? 'https://graph.facebook.com',
    tiktok: env.TIKTOK_API_URL ?? 'https://open.tiktokapis.com',
  },
  pollIntervalMs: number('POLL_INTERVAL_MS', 5000, 1),
};

new Intl.DateTimeFormat('fr', { timeZone: config.timezone }); // échoue tôt si le fuseau est invalide
mkdirSync(config.mediaDir, { recursive: true });
