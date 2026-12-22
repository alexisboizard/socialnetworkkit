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

const dataDir = resolve(env.DATA_DIR ?? 'data');
const port = Number(env.PORT ?? 3000);

export const config = {
  port,
  /** Adresse publique, sans barre finale. Les réseaux y téléchargent les médias. */
  publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
  adminPassword: required('ADMIN_PASSWORD', 12),
  appSecret: required('APP_SECRET', 32),
  dataDir,
  mediaDir: join(dataDir, 'media'),
  timezone: env.TIMEZONE ?? 'Europe/Paris',
  maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 500) * 1024 * 1024,
  syncMinutes: Number(env.SYNC_MINUTES ?? 30),
  trustProxy: Number(env.TRUST_PROXY ?? 1),
  graphVersion: env.META_GRAPH_VERSION ?? 'v27.0',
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
  pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 5000),
};

new Intl.DateTimeFormat('fr', { timeZone: config.timezone }); // échoue tôt si le fuseau est invalide
mkdirSync(config.mediaDir, { recursive: true });
