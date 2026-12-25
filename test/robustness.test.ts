import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, afterEach, test } from 'node:test';
import sharp from 'sharp';
import { calls, overrides, site } from './setup.ts';

const accounts = await import('../src/accounts.ts');
const posts = await import('../src/posts.ts');
const inbox = await import('../src/inbox.ts');
const media = await import('../src/media.ts');
const { get, run } = await import('../src/db.ts');
const { sign } = await import('../src/util.ts');
const { app } = await import('../src/server.ts');
const { config } = await import('../src/config.ts');

const server = app.listen(config.port);
after(() => server.close());
afterEach(() => { overrides.length = 0; });

const profileId = accounts.listProfiles()[0]!.id;
const connect = (platform: string) => accounts.finishConnection(platform, 'code', sign('connect', { platform, profileId }, 60));
for (const p of ['instagram', 'facebook', 'tiktok']) await connect(p);
const id = (platform: string) => accounts.listAccounts().find((a) => a.platform === platform)!.id;
const picture = async (width: number, height: number) => {
  const path = media.tempPath();
  await sharp({ create: { width, height, channels: 3, background: '#0a0' } }).png().toFile(path);
  return media.importFile(path, 'a.png');
};
const image = await picture(9, 9);
const mp4 = media.tempPath();
await writeFile(mp4, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(100)]));
const video = await media.importFile(mp4, 'clip.mp4');
const publish = async (platform: string, mediaIds: string[], options = {}) =>
  (await posts.publishPost(posts.createPost({ accountIds: [id(platform)], content: 'x', mediaIds, options }, 't').id)).targets[0]!;

test('réponse illisible au moment de publier : à vérifier, jamais « échec »', async () => {
  overrides.push({ match: /media_publish|page1\/(feed|photos|videos)/, reply: () => 'illisible' });
  assert.equal((await publish('instagram', [image.id])).status, 'uncertain');
  assert.equal((await publish('facebook', [])).status, 'uncertain');
  assert.equal((await publish('facebook', [image.id])).status, 'uncertain');
  assert.equal((await publish('facebook', [video.id])).status, 'uncertain');
});

test('TikTok : erreur serveur sur le dernier morceau, à vérifier', async () => {
  overrides.push({ match: /PUT \/upload/, reply: () => [503, {}] });
  assert.equal((await publish('tiktok', [video.id], { tiktokPrivacy: 'SELF_ONLY' })).status, 'uncertain');
});

test('TikTok : vidéo en brouillon, la légende à recopier est signalée', async () => {
  overrides.push({ match: /status\/fetch/, reply: () => [200, { data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } }] });
  const target = await publish('tiktok', [video.id], { tiktokDraft: true });
  assert.equal(target.status, 'published');
  assert.match(target.message!, /ne reçoit pas la légende/);
  const init = calls.findLast((c) => c.path.endsWith('/init/'))!;
  assert.equal(init.path, '/v2/post/publish/inbox/video/init/');
  assert.deepEqual(Object.keys(init.body), ['source_info']);
});

test('TikTok : identifiant à 19 chiffres conservé dans le lien', async () => {
  overrides.push({ match: /status\/fetch/, reply: () => 'grand identifiant' });
  assert.match((await publish('tiktok', [video.id], { tiktokPrivacy: 'SELF_ONLY' })).url!, /\/7512345678901234567$/);
});

test('Instagram : une lecture d’état ratée ne fait pas échouer la publication', async () => {
  let failures = 0;
  overrides.push({ match: /GET \/v27\.0\/id\d+$/, reply: () => (failures++ ? [200, { status_code: 'FINISHED', permalink: 'https://instagram.com/p/new' }] : 'cut') });
  assert.equal((await publish('instagram', [image.id])).status, 'published');
});

test('TikTok injoignable avec un jeton périmé : le compte reste connecté', async () => {
  const expire = () => run('UPDATE accounts SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), id('tiktok'));
  const stale = () => accounts.listAccounts().find((a) => a.platform === 'tiktok')!.needsReconnect;
  for (const reply of ['cut', [503, {}], [429, {}]] as const) {
    expire();
    overrides.push({ match: /oauth\/token/, reply: () => reply as any });
    await assert.rejects(accounts.tiktokOptions(id('tiktok')));
    assert.equal(stale(), false);
    overrides.length = 0;
  }
  overrides.push({ match: /oauth\/token/, reply: () => [400, { error: 'invalid_grant', error_description: 'expired' }] });
  await assert.rejects(accounts.tiktokOptions(id('tiktok')), /Reconnecte/);
  assert.equal(stale(), true);
  overrides.length = 0;
  await connect('tiktok');
});

test('réponse à un commentaire ou message coupée : le doute est annoncé', async () => {
  await inbox.syncAccount(id('instagram'));
  overrides.push({ match: /\/replies|me\/messages/, reply: () => 'cut' });
  await assert.rejects(inbox.replyToComment(inbox.listComments()[0]!.id, 'x'), /peut-être/);
  await assert.rejects(inbox.sendMessage(inbox.listConversations()[0].id, 'x'), /peut-être/);
});

test('import par URL : nom mal encodé accepté, aucun fichier temporaire oublié', async () => {
  assert.equal(media.nameFromUrl('https://x.test/promo%20-20%.jpg'), 'promo%20-20%.jpg');
  assert.equal(media.nameFromUrl('https://x.test/mon%20vase.jpg?a=1'), 'mon vase.jpg');
  assert.deepEqual((await readdir(config.mediaDir)).filter((f) => f.startsWith('.')), []);
});

test('grande photo réduite pour passer partout', async () => {
  const big = await picture(6000, 3000);
  assert.deepEqual([big.width, big.height], [2880, 1440]);
  assert.deepEqual([image.width, image.height], [9, 9]);
});

test('réglages vides ou absurdes : valeur par défaut ou refus, jamais une boucle', () => {
  const read = (extra: Record<string, string>) => execFileSync(process.execPath, ['--input-type=module', '-e',
    `const { config } = await import(${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)}); console.log(JSON.stringify([config.syncMinutes, config.publicUrl, config.timezone, config.maxUploadBytes]))`],
  { env: { ...process.env, PORT: '3000', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  assert.deepEqual(JSON.parse(read({ SYNC_MINUTES: '', PUBLIC_URL: '', TIMEZONE: '', MAX_UPLOAD_MB: '' })), [30, 'http://localhost:3000', 'Europe/Paris', 500 * 1024 * 1024]);
  const wrong: Record<string, string>[] = [{ SYNC_MINUTES: '0' }, { SYNC_MINUTES: 'abc' }, { MAX_UPLOAD_MB: 'abc' }, { PUBLIC_URL: 'social.example.com' }];
  for (const extra of wrong) assert.throws(() => read(extra), /doit être/, JSON.stringify(extra));
});

test('formulaires vides : refus propre, pas d’erreur interne', async () => {
  assert.equal((await fetch(`${site}/login`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${site}/oauth/consent`, { method: 'POST' })).status, 400);
});

test('lien d’envoi périmé : réponse JSON hors navigateur', async () => {
  const r = await fetch(`${site}/upload/faux`, { method: 'POST' });
  assert.equal(r.status, 403);
  assert.match((await r.json() as any).error, /expiré/);
});

test('assistant avec secret : toujours connecté après 30 jours', async () => {
  const client = await (await fetch(`${site}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://app.test/cb'], token_endpoint_auth_method: 'client_secret_post' }),
  })).json() as any;
  assert.equal(client.client_secret_expires_at, 0);
  // Client enregistré par une version précédente, secret périmé depuis.
  run('UPDATE oauth_clients SET data = ? WHERE id = ?', JSON.stringify({ ...client, client_secret_expires_at: 1 }), client.client_id);
  const r = await fetch(`${site}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x', client_id: client.client_id, client_secret: client.client_secret }) });
  assert.equal((await r.json() as any).error, 'invalid_grant');
});
