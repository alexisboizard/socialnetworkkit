import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { calls, overrides } from './setup.ts';

process.env.INSTAGRAM_LOGIN_CONFIG_ID = '42';
process.env.FACEBOOK_LOGIN_CONFIG_ID = '43';
// Tout doit passer par l'API Facebook : une adresse Instagram injoignable le prouve.
process.env.INSTAGRAM_GRAPH_URL = process.env.INSTAGRAM_API_URL = 'http://127.0.0.1:1';

const accounts = await import('../src/accounts.ts');
const posts = await import('../src/posts.ts');
const inbox = await import('../src/inbox.ts');
const media = await import('../src/media.ts');
const { all } = await import('../src/db.ts');
const { decrypt, sign } = await import('../src/util.ts');
const profileId = accounts.listProfiles()[0]!.id;
const connect = () => accounts.finishConnection('instagram', 'code', sign('connect', { platform: 'instagram', profileId }, 60));

test('Instagram par la connexion Facebook : du lien de connexion à la publication', async () => {
  const url = new URL(accounts.authorizeUrl('instagram', profileId));
  assert.equal(url.host, 'www.facebook.com');
  assert.equal(url.searchParams.get('config_id'), '42');
  assert.match(url.searchParams.get('redirect_uri')!, /\/connect\/instagram\/callback$/);

  assert.deepEqual(await connect(), ['atelier3d']);
  assert.equal(decrypt(all('SELECT access_token FROM accounts')[0].access_token), 'fb-page');
  const accountId = accounts.listAccounts()[0]!.id;

  const png = media.tempPath();
  await sharp({ create: { width: 9, height: 9, channels: 3, background: '#0a0' } }).png().toFile(png);
  const image = await media.importFile(png, 'a.png');
  const post = posts.createPost({ accountIds: [accountId], content: 'Test', mediaIds: [image.id] }, 't');
  assert.equal((await posts.publishPost(post.id)).status, 'published');
  assert.equal(calls.find((c) => c.path.endsWith('/ig1/media_publish'))!.auth, 'Bearer fb-page');

  assert.deepEqual((await inbox.syncAccount(accountId)).problems, []);
  assert.equal(inbox.listComments().length, 1);
  assert.equal(inbox.listConversations().length, 2);
});

test('musique : recherche, publication avec le son choisi, refus hors reel', async () => {
  const accountId = accounts.listAccounts()[0]!.id;
  const [track] = await accounts.searchAudio(accountId, 'calme');
  assert.deepEqual(track, { audioId: '587', title: 'calme', artist: 'Shuba', durationSeconds: 154, previewUrl: 'https://cdn.example/a.mp3', adsEligible: null });
  assert.equal(calls.find((c) => c.path.endsWith('/ig_audio'))!.query.get('user_id'), 'ig1');

  const file = media.tempPath();
  await writeFile(file, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(50)]));
  const video = await media.importFile(file, 'reel.mp4');
  const post = posts.createPost({ accountIds: [accountId], content: 'Reel', mediaIds: [video.id], options: { instagramAudio: { audioId: '587' }, firstComment: 'x' } }, 't');
  assert.deepEqual(posts.updatePost(post.id, { options: { firstComment: null } }).options, { instagramAudio: { audioId: '587' } });
  assert.equal((await posts.publishPost(post.id)).status, 'published');
  const sent = calls.findLast((c) => c.method === 'POST' && c.path.endsWith('/ig1/media'))!.body;
  assert.deepEqual(JSON.parse(sent.audio_configuration), { audio_id: '587', audio_volume: 100, video_volume: 100 });

  const photo = posts.createPost({ accountIds: [accountId], content: 'P', mediaIds: [media.listMedia().find((m) => m.type === 'image')!.id], options: { instagramAudio: { audioId: '587' } } }, 't');
  await assert.rejects(posts.publishPost(photo.id), /que sur un reel/);
});

test('jeton court prolongé', async () => {
  let exchanged = false;
  overrides.push({ match: /GET .*oauth\/access_token/, reply: (c) => {
    if (c.query.get('grant_type') === 'fb_exchange_token') { exchanged = true; return [200, { access_token: 'long' }]; }
    return [200, { access_token: 'court', expires_in: 3600 }];
  } });
  await connect();
  assert.ok(exchanged);
});

test('aucun compte trouvé : la vraie cause est expliquée', async () => {
  const all = ['instagram_basic', 'pages_show_list', 'pages_read_engagement'];
  const meta = (pages: unknown[], scopes: string[], granular: unknown[] = []) => {
    overrides.length = 0;
    overrides.push({ match: /me\/accounts/, reply: () => [200, { data: pages }] });
    overrides.push({ match: /debug_token/, reply: () => [200, { data: { scopes, granular_scopes: granular } }] });
  };
  meta([], ['pages_show_list']);
  await assert.rejects(connect(), /pas accordé ces autorisations : instagram_basic, pages_read_engagement/);
  meta([], all);
  await assert.rejects(connect(), /aucune Page Facebook/);
  meta([{ id: 'p', name: 'LayerCraft', access_token: 't' }], all);
  await assert.rejects(connect(), /« LayerCraft », mais sans compte Instagram lié/);
});

test('Page absente de la liste mais autorisée : retrouvée grâce au jeton', async () => {
  overrides.length = 0;
  overrides.push({ match: /me\/accounts/, reply: () => [200, { data: [] }] });
  overrides.push({ match: /debug_token/, reply: () => [200, { data: { scopes: [], granular_scopes: [{ scope: 'pages_show_list', target_ids: ['page9'] }, { scope: 'instagram_basic', target_ids: ['ig1'] }] } }] });
  overrides.push({ match: /\/page9$/, reply: () => [200, { id: 'page9', name: 'P', access_token: 'fb-page', instagram_business_account: { id: 'ig1', username: 'atelier3d' } }] });
  assert.deepEqual(await connect(), ['atelier3d']);
});

test('Page Facebook : configuration dédiée, Page oubliée retrouvée, autorisation manquante expliquée', async () => {
  const url = new URL(accounts.authorizeUrl('facebook', profileId));
  assert.equal(url.searchParams.get('config_id'), '43');
  assert.equal(url.searchParams.get('override_default_response_type'), 'true');
  assert.equal(url.searchParams.get('scope'), null);

  const link = () => accounts.finishConnection('facebook', 'code', sign('connect', { platform: 'facebook', profileId }, 60));
  const token = (scopes: string[], target_ids: string[]) => {
    overrides.length = 0;
    overrides.push({ match: /me\/accounts/, reply: () => [200, { data: [] }] });
    overrides.push({ match: /debug_token/, reply: () => [200, { data: { scopes, granular_scopes: [{ scope: 'pages_show_list', target_ids }] } }] });
    overrides.push({ match: /\/page7$/, reply: () => [200, { id: 'page7', name: 'Atelier', access_token: 'jeton-page7' }] });
  };
  token(['pages_show_list', 'pages_read_engagement'], []);
  await assert.rejects(link(), /pas accordé ces autorisations : pages_manage_posts\./);
  token(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'], []);
  await assert.rejects(link(), /Aucune Page Facebook/);
  token(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'], ['page7']);
  assert.deepEqual(await link(), ['Atelier']);
  overrides.length = 0;
});
