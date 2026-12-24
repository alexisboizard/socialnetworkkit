import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Call { method: string; path: string; query: URLSearchParams; body: any; auth?: string }
export const calls: Call[] = [];
/** Réponses imposées par un test ; la première qui correspond gagne. */
export const overrides: { match: RegExp; reply: (c: Call) => [number, unknown] | 'cut' | 'illisible' | 'grand identifiant' }[] = [];

let base = '';
let ids = 100;
const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000).toISOString();

function answer(c: Call): [number, unknown] {
  const p = c.path.replace(/^\/v27\.0/, '');
  if (p === '/oauth/access_token' && c.method === 'POST') return [200, { access_token: 'ig-short', user_id: 1 }];
  if (p === '/access_token') return [200, { access_token: 'ig-long', expires_in: 5184000 }];
  if (p === '/oauth/access_token') return [200, { access_token: 'fb-user' }];
  if (p === '/me/accounts' && c.query.get('fields')!.includes('instagram')) return [200, { data: [{ id: 'page0', access_token: 'sans-ig' }, { id: 'page1', access_token: 'fb-page', instagram_business_account: { id: 'ig1', username: 'atelier3d' } }] }];
  if (p === '/me/accounts') return [200, { data: [{ id: 'page1', name: 'Atelier', access_token: 'fb-page' }] }];
  if (p === '/me') return [200, { user_id: 'ig1', username: 'atelier3d', followers_count: 1234 }];
  if (p === '/ig1/media' && c.method === 'GET') return [200, { data: [{ id: 'm1', caption: 'Vase <img src=x onerror=alert(1)>', permalink: 'https://instagram.com/p/m1', timestamp: hoursAgo(30), like_count: 40, comments_count: 1 }] }];
  if (p === '/ig1') return [200, { followers_count: 1234 }];
  if (p === '/ig_audio') return [200, { audio: [{ audio_id: '587', title: c.query.get('search_query') ?? 'Tendance', display_artist: 'Shuba', duration_in_ms: 153760, download_url: 'https://cdn.example/a.mp3' }] }];
  if (p === '/m1/insights') return [200, { data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'reach', values: [{ value: 700 }] }, { name: 'shares', values: [{ value: 5 }] }, { name: 'saved', values: [{ value: 7 }] }] }];
  if (p === '/m1/comments') return [200, { data: [{ id: 'c1', text: 'Quel filament ? <b>merci</b>', username: 'lea', timestamp: hoursAgo(3) }] }];
  if (p === '/me/conversations') return [200, { data: [
    { id: 't1', updated_time: hoursAgo(2), messages: { data: [{ id: 'x1', created_time: hoursAgo(2), from: { id: 'u1', username: 'lea' }, to: { data: [{ id: 'ig1', username: 'atelier3d' }] }, message: 'Bonjour, tu livres ?' }] } },
    { id: 't2', updated_time: hoursAgo(50), messages: { data: [{ id: 'x2', created_time: hoursAgo(50), from: { id: 'u2', username: 'tom' }, to: { data: [{ id: 'ig1', username: 'atelier3d' }] }, message: 'Salut' }] } }] }];
  if (p === '/me/messages') return [200, { message_id: `mid${ids++}` }];
  if (p === '/page1/posts') return [200, { data: [] }];
  if (p === '/page1/conversations') return [200, { data: [] }];
  if (p === '/page1') return [200, { followers_count: 88 }];
  if (p === '/v2/oauth/token/') return [200, { access_token: `tt-${ids++}`, refresh_token: 'tt-refresh', expires_in: 86400 }];
  if (p === '/v2/user/info/') return [200, { data: { user: { open_id: 'tt1', username: 'atelier.tt', follower_count: 50 } }, error: { code: 'ok' } }];
  if (p === '/v2/post/publish/creator_info/query/') return [200, { data: { creator_nickname: 'Atelier', privacy_level_options: ['SELF_ONLY'], comment_disabled: false }, error: { code: 'ok' } }];
  if (p.endsWith('video/init/')) return [200, { data: { publish_id: 'pub1', upload_url: `${base}/upload` }, error: { code: 'ok' } }];
  if (p === '/upload') return [201, {}];
  if (p === '/v2/post/publish/status/fetch/') return [200, { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [777] }, error: { code: 'ok' } }];
  if (p === '/v2/video/list/') return [200, { data: { videos: [] }, error: { code: 'ok' } }];
  if (c.method === 'POST') return [200, { id: `id${ids++}` }];
  return [200, { status_code: 'FINISHED', permalink: 'https://instagram.com/p/new', permalink_url: '/page1/posts/new' }];
}

const fake = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (d) => chunks.push(d)).on('end', () => {
    const url = new URL(req.url!, 'http://x');
    const raw = Buffer.concat(chunks);
    const type = req.headers['content-type'] ?? '';
    const body = type.includes('json') ? JSON.parse(raw.toString()) : type.includes('urlencoded') ? Object.fromEntries(new URLSearchParams(raw.toString())) : raw;
    const c: Call = { method: req.method!, path: url.pathname, query: url.searchParams, body, auth: req.headers.authorization };
    calls.push(c);
    const custom = overrides.find((o) => o.match.test(`${c.method} ${c.path}`))?.reply(c);
    if (custom === 'cut') return void req.socket.destroy();
    if (custom === 'illisible') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":');
    // Écrit à la main : JSON.stringify ne sait pas produire un entier de 19 chiffres.
    if (custom === 'grand identifiant') return void res.writeHead(200).end('{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7512345678901234567]},"error":{"code":"ok"}}');
    // Comme le vrai TikTok : aucun paramètre accepté après le type du formulaire.
    const malformed = url.pathname === '/v2/oauth/token/' && type !== 'application/x-www-form-urlencoded';
    const [status, json] = custom ?? (malformed ? [400, { error: 'invalid_request', error_description: 'The request parameters are malformed.' }] : answer(c));
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
fake.unref();
base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

export const PASSWORD = 'mot-de-passe-de-test';
const port = Number(process.env.TEST_PORT ?? 20000 + (process.pid % 20000));
export const site = `http://localhost:${port}`;
Object.assign(process.env, {
  PORT: String(port), PUBLIC_URL: site, ADMIN_PASSWORD: PASSWORD, APP_SECRET: 'x'.repeat(40), TIMEZONE: 'Europe/Paris', POLL_INTERVAL_MS: '5',
  DATA_DIR: mkdtempSync(join(tmpdir(), 'snk-')), INSTAGRAM_APP_ID: 'a', INSTAGRAM_APP_SECRET: 'b', FACEBOOK_APP_ID: 'a', FACEBOOK_APP_SECRET: 'b',
  TIKTOK_CLIENT_KEY: 'a', TIKTOK_CLIENT_SECRET: 'b', INSTAGRAM_GRAPH_URL: base, INSTAGRAM_API_URL: base, FACEBOOK_GRAPH_URL: base, TIKTOK_API_URL: base,
});
