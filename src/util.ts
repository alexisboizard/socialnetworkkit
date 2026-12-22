import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { UserError } from './errors.ts';

export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
export const newSecret = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const now = () => new Date().toISOString();

const derive = (use: string) => Buffer.from(hkdfSync('sha256', config.appSecret, 'socialnetworkkit', use, 32));
const encryptionKey = derive('tokens');
const signingKey = derive('signature');

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decrypt(sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** Valeur signée à durée limitée : session, état OAuth, lien d'envoi. */
export function sign(purpose: string, payload: object, ttlSeconds: number): string {
  const body = Buffer.from(JSON.stringify({ ...payload, p: purpose, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
  return `${body}.${createHmac('sha256', signingKey).update(body).digest('base64url')}`;
}

export function verify<T>(purpose: string, token: string | undefined): T | null {
  const [body, mac] = (token ?? '').split('.');
  if (!body || !mac) return null;
  if (!safeEqual(mac, createHmac('sha256', signingKey).update(body).digest('base64url'))) return null;
  const data = JSON.parse(Buffer.from(body, 'base64url').toString());
  return data.p === purpose && data.exp > Date.now() ? (data as T) : null;
}

function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(instant).map((p) => [p.type, Number(p.value)]),
  );
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(instant / 1000) * 1000;
}

/** ISO 8601 vers UTC. Sans décalage, l'heure est lue dans le fuseau configuré. */
export function parseDate(value: string, timeZone = config.timezone): string {
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const asUtc = Date.parse(hasOffset ? value : `${value.length === 10 ? `${value}T00:00` : value}Z`);
  if (Number.isNaN(asUtc)) throw new UserError(`Date invalide : ${value}`);
  if (hasOffset) return new Date(asUtc).toISOString();
  const guess = asUtc - zoneOffsetMs(asUtc, timeZone);
  return new Date(asUtc - zoneOffsetMs(guess, timeZone)).toISOString();
}

/** Jour de semaine (0 = lundi) et heure locale d'un instant. */
export function localSlot(iso: string): { weekday: number; hour: number } {
  const instant = Date.parse(iso);
  const local = new Date(instant + zoneOffsetMs(instant, config.timezone));
  return { weekday: (local.getUTCDay() + 6) % 7, hour: local.getUTCHours() };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Attend une tâche au plus `ms`, sans l'interrompre. */
export async function waitAtMost(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
