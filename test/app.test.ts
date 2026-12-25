import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { after, afterEach, test } from 'node:test';
import sharp from 'sharp';
import { calls, overrides, PASSWORD, site } from './setup.ts';

const accounts = await import('../src/accounts.ts');
const posts = await import('../src/posts.ts');
const inbox = await import('../src/inbox.ts');
const media = await import('../src/media.ts');
const { all, get, run } = await import('../src/db.ts');
const { parseDate, sign } = await import('../src/util.ts');
const { chunkPlan } = await import('../src/providers/tiktok.ts');
const { app } = await import('../src/server.ts');
const { config } = await import('../src/config.ts');

const server = app.listen(config.port);
after(() => server.close());
afterEach(() => { overrides.length = 0; });

const profileId = accounts.listProfiles()[0]!.id;
for (const p of ['instagram', 'facebook', 'tiktok']) await accounts.finishConnection(p, 'code', sign('connect', { platform: p, profileId }, 60));
const id = (platform: string) => accounts.listAccounts().find((a) => a.platform === platform)!.id;

const png = media.tempPath();
await sharp({ create: { width: 20, height: 10, channels: 4, background: '#0a0' } }).png().toFile(png);
const image = await media.importFile(png, 'vase.png');
const mp4 = media.tempPath();
await writeFile(mp4, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(100)]));
const video = await media.importFile(mp4, 'clip.mp4');
const count = (pattern: RegExp) => calls.filter((c) => pattern.test(`${c.method} ${c.path}`)).length;

test('les jetons sont chiffrés en base et absents des vues', () => {
  assert.ok(!all<any>('SELECT access_token FROM accounts').some((r) => /ig-long|fb-page|tt-/.test(r.access_token)));
  assert.ok(!JSON.stringify(accounts.listAccounts()).includes('oken'));
});

test('dates : heure locale, heure d’été et décalage explicite', () => {
  assert.equal(parseDate('2027-01-10T18:00'), '2027-01-10T17:00:00.000Z');
  assert.equal(parseDate('2027-07-10T18:00:00'), '2027-07-10T16:00:00.000Z');
  assert.equal(parseDate('2027-07-10T18:00:00+01:00'), '2027-07-10T17:00:00.000Z');
  assert.throws(() => parseDate('demain'));
});

test('les images deviennent des JPEG, les fichiers inconnus sont refusés', async () => {
  assert.match(image.url, /\.jpg$/);
  assert.equal(video.type, 'video');
  const bad = media.tempPath();
  await writeFile(bad, '<script>alert(1)</script>');
  await assert.rejects(media.importFile(bad, 'x.jpg'), /Format non reconnu/);
});

test('import par URL : réseau interne refusé', async () => {
  for (const url of ['http://127.0.0.1/a.jpg', 'http://localhost/a.jpg', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'file:///etc/passwd']) {
    await assert.rejects(media.importUrl(url), /Internet|Adresse invalide/, url);
  }
  assert.ok(media.isPublicAddress('8.8.8.8') && media.isPublicAddress('2606:4700::1111'));
});

test('publie sur les trois réseaux et garde les liens', async () => {
  const post = posts.createPost({ accountIds: [id('instagram'), id('facebook')], content: 'Nouveau vase', mediaIds: [image.id], options: { firstComment: '#3d' } }, 'test');
  const done = await posts.publishPost(post.id);
  assert.equal(done.status, 'published', JSON.stringify(done.targets));
  assert.ok(done.targets.every((t) => t.url));
  const tt = posts.createPost({ accountIds: [id('tiktok')], content: 'Clip', mediaIds: [video.id], options: { tiktokPrivacy: 'SELF_ONLY' } }, 'test');
  assert.equal((await posts.publishPost(tt.id)).targets[0]!.url, 'https://www.tiktok.com/@atelier.tt/video/777');
  const init = calls.find((c) => c.path === '/v2/post/publish/video/init/')!;
  assert.deepEqual(init.body.post_info, { privacy_level: 'SELF_ONLY', disable_comment: true, brand_content_toggle: false, brand_organic_toggle: false, is_aigc: false, disable_duet: true, disable_stitch: true, title: 'Clip' });
  const sent = calls.find((c) => c.path === '/upload')!;
  assert.equal(sent.body.length, 112);
  await assert.rejects(posts.publishPost(tt.id), /déjà publié/);
});

test('TikTok : interactions fermées sauf accord, et jamais contre les réglages du compte', async () => {
  overrides.push({ match: /creator_info/, reply: () => [200, { data: { privacy_level_options: ['SELF_ONLY'], stitch_disabled: true }, error: { code: 'ok' } }] });
  const options = { tiktokPrivacy: 'SELF_ONLY', tiktokAllowComment: true, tiktokAllowStitch: true } as const;
  await posts.publishPost(posts.createPost({ accountIds: [id('tiktok')], content: 'Clip', mediaIds: [video.id], options }, 'test').id);
  const { disable_comment, disable_duet, disable_stitch } = calls.findLast((c) => c.path === '/v2/post/publish/video/init/')!.body.post_info;
  assert.deepEqual({ disable_comment, disable_duet, disable_stitch }, { disable_comment: false, disable_duet: true, disable_stitch: true });
});

test('échec partiel : la relance ne republie pas ce qui est en ligne', async () => {
  overrides.push({ match: /POST \/v27\.0\/page1\/photos/, reply: () => [400, { error: { message: 'Refusé', code: 1 } }] });
  const post = posts.createPost({ accountIds: [id('instagram'), id('facebook')], content: 'A', mediaIds: [image.id] }, 'test');
  assert.equal((await posts.publishPost(post.id)).status, 'partial');
  overrides.length = 0;
  const before = count(/media_publish/);
  assert.equal((await posts.publishPost(post.id)).status, 'published');
  assert.equal(count(/media_publish/), before);
});

test('coupure réseau au moment de publier : incertain, relance seulement confirmée', async () => {
  overrides.push({ match: /media_publish/, reply: () => 'cut' });
  const post = posts.createPost({ accountIds: [id('instagram')], content: 'B', mediaIds: [image.id] }, 'test');
  assert.equal((await posts.publishPost(post.id)).targets[0]!.status, 'uncertain');
  overrides.length = 0;
  await assert.rejects(posts.publishPost(post.id), /incertain/);
  assert.throws(() => posts.updatePost(post.id, { content: 'C' }), /peut-être déjà en ligne/);
  assert.equal((await posts.publishPost(post.id, { retryUncertain: true })).status, 'published');
});

test('règles des réseaux vérifiées avant de programmer', () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  assert.throws(() => posts.createPost({ accountIds: [id('instagram')], content: 'x', scheduledFor: future }, 't'), /au moins une image/);
  assert.throws(() => posts.createPost({ accountIds: [id('tiktok')], content: 'x', mediaIds: [video.id], scheduledFor: future }, 't'), /visibilité TikTok/);
  assert.throws(() => posts.createPost({ accountIds: [id('facebook')], content: 'x', scheduledFor: '2020-01-01' }, 't'), /déjà passée/);
});

test('planificateur : envoie à l’heure une seule fois, retient les posts trop en retard', async () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const due = posts.createPost({ accountIds: [id('facebook')], content: 'À l’heure', scheduledFor: future }, 't');
  const late = posts.createPost({ accountIds: [id('facebook')], content: 'Trop tard', scheduledFor: future }, 't');
  run('UPDATE posts SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 60_000).toISOString(), due.id);
  run('UPDATE posts SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 5 * 3600_000).toISOString(), late.id);
  const before = count(/page1\/feed/);
  posts.publishDue();
  posts.publishDue();
  await posts.publicationsDone();
  assert.equal(posts.getPost(due.id).status, 'published');
  assert.match(posts.getPost(late.id).targets[0]!.message!, /Heure manquée/);
  assert.equal(count(/page1\/feed/), before + 1);
});

test('redémarrage en pleine publication : à vérifier, jamais relancé seul', () => {
  const post = posts.createPost({ accountIds: [id('facebook')], content: 'Coupé' }, 't');
  run(`UPDATE posts SET status = 'publishing' WHERE id = ?`, post.id);
  run(`UPDATE post_targets SET status = 'publishing' WHERE post_id = ?`, post.id);
  posts.recoverInterrupted();
  assert.equal(posts.getPost(post.id).targets[0]!.status, 'uncertain');
});

test('jeton expiré : compte à reconnecter', async () => {
  overrides.push({ match: /page1/, reply: () => [400, { error: { message: 'Session expirée', code: 190 } }] });
  await inbox.syncAccount(id('facebook'));
  overrides.length = 0;
  assert.equal(accounts.listAccounts().find((a) => a.platform === 'facebook')!.needsReconnect, true);
  await accounts.finishConnection('facebook', 'code', sign('connect', { platform: 'facebook', profileId }, 60));
  assert.equal(accounts.listAccounts().find((a) => a.platform === 'facebook')!.needsReconnect, false);
});

test('TikTok : un seul renouvellement même avec des appels simultanés', async () => {
  run('UPDATE accounts SET expires_at = ? WHERE id = ?', new Date(Date.now() + 1000).toISOString(), id('tiktok'));
  const before = count(/oauth\/token/);
  await Promise.all([accounts.tiktokOptions(id('tiktok')), accounts.tiktokOptions(id('tiktok'))]);
  assert.equal(count(/oauth\/token/), before + 1);
});

test('TikTok : découpage des gros fichiers', () => {
  const MB = 1024 * 1024;
  assert.deepEqual(chunkPlan(10 * MB), { chunk_size: 10 * MB, total_chunk_count: 1 });
  assert.deepEqual(chunkPlan(100 * MB), { chunk_size: 32 * MB, total_chunk_count: 3 });
});

test('réception : synchronisation, réponse, fenêtre de 24 h', async () => {
  assert.deepEqual((await inbox.syncAccount(id('instagram'))).problems, []);
  await inbox.syncAccount(id('instagram'));
  const [comment, ...rest] = inbox.listComments();
  assert.equal(rest.length, 0);
  await inbox.replyToComment(comment!.id, 'Du PLA');
  assert.equal(inbox.listComments().length, 0);
  const [open, closed] = inbox.listConversations();
  assert.equal((await inbox.sendMessage(open.id, 'Oui !')).messages.at(-1)!.text, 'Oui !');
  await assert.rejects(inbox.sendMessage(closed.id, 'Trop tard'), /24 h/);
  assert.equal(inbox.topPosts()[0]!.interactions, 53);
  assert.equal(inbox.getStats().find((a) => a.platform === 'instagram')!.followers, 1234);
});

test('tableau de bord : fermé sans session, écritures d’un autre site refusées', async () => {
  assert.equal((await fetch(`${site}/api/overview`)).status, 401);
  assert.equal((await fetch(site, { redirect: 'manual' })).status, 302);
  const login = await fetch(`${site}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ password: PASSWORD, next: '//evil.example' }) });
  assert.equal(login.headers.get('location'), '/');
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await fetch(`${site}/api/overview`, { headers: { cookie } })).status, 200);
  const evil = await fetch(`${site}/api/profiles`, { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"name":"x"}' });
  assert.equal(evil.status, 403);
  for (const path of ['/style.css', '/app.js', '/fonts/text.woff2', '/fonts/display.woff2', '/privacy', '/terms']) assert.equal((await fetch(site + path)).status, 200, path);
  const home = await (await fetch(site)).text();
  assert.ok(home.includes('href="/privacy"') && home.includes('href="/terms"'));
  assert.equal((await fetch(image.url)).headers.get('content-type'), 'image/jpeg');
});

async function connect(access: 'read' | 'write') {
  let saved: any = {};
  let target: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: 'https://claude.ai/api/mcp/auth_callback',
    clientMetadata: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' },
    clientInformation: () => saved.client, saveClientInformation: (c) => { saved.client = c; },
    tokens: () => saved.tokens, saveTokens: (t) => { saved.tokens = t; },
    redirectToAuthorization: (u) => { target = u; }, saveCodeVerifier: (v) => { saved.verifier = v; }, codeVerifier: () => saved.verifier,
  };
  assert.equal(await auth(provider, { serverUrl: `${site}/mcp` }), 'REDIRECT');
  const html = await (await fetch(target!)).text();
  const request = html.match(/name="request" value="([^"]+)"/)![1]!;
  const consent = (password: string) => fetch(`${site}/oauth/consent`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ request, access, decision: 'allow', password, name: 'Claude' }) });
  assert.equal((await consent('faux')).status, 401);
  const back = new URL((await consent(PASSWORD)).headers.get('location')!);
  assert.equal(back.origin, 'https://claude.ai');
  assert.equal(await auth(provider, { serverUrl: `${site}/mcp`, authorizationCode: back.searchParams.get('code')! }), 'AUTHORIZED');
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${site}/mcp`), { authProvider: provider }));
  return { client, provider, saved: () => saved };
}

test('MCP : OAuth complet, outils, renouvellement et retrait', async () => {
  const denied = await fetch(`${site}/mcp`, { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate')!, /resource_metadata/);

  const { client, provider, saved } = await connect('write');
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes('publish_post') && tools.includes('whoami'));
  const callTool = async (name: string, args = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: r.isError, text: r.content[0].text as string };
  };
  const who = JSON.parse((await callTool('whoami')).text);
  assert.equal(who.accounts.length, 3);
  const created = JSON.parse((await callTool('create_post', { accountIds: [who.accounts.find((a: any) => a.platform === 'facebook').id], content: 'Par une IA' })).text);
  assert.equal(created.source, 'Claude');
  assert.equal(created.status, 'draft');
  const link = JSON.parse((await callTool('create_upload_link')).text);
  const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(50)]);
  const send = (accept: string, content: Buffer) => {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(content)]), 'reel.mp4');
    return fetch(link.url, { method: 'POST', body: form, headers: { accept } });
  };
  const [sent] = await (await send('*/*', video)).json() as any[];
  assert.equal(sent.type, 'video');
  assert.ok(JSON.parse((await callTool('list_media')).text).some((m: any) => m.id === sent.id));
  assert.match(await (await send('text/html', video)).text(), /Fichier reçu/);
  const bad = await send('*/*', Buffer.from('rien'));
  assert.equal(bad.status, 400);
  assert.match((await bad.json() as any).error, /Format non reconnu/);

  const refused = await callTool('get_post', { postId: 'rien' });
  assert.ok(refused.error && refused.text.includes('Post inconnu'));

  const first = saved().tokens.access_token;
  assert.equal(await auth(provider, { serverUrl: `${site}/mcp` }), 'AUTHORIZED');
  assert.notEqual(saved().tokens.access_token, first);
  const grant = get<any>(`SELECT grant_id FROM tokens WHERE name = 'Claude' LIMIT 1`)!.grant_id;
  (await import('../src/oauth.ts')).revokeGrant(grant);
  assert.equal((await fetch(`${site}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${saved().tokens.access_token}` } })).status, 401);
});

test('MCP : un accès en lecture ne voit aucun outil d’écriture', async () => {
  const { client } = await connect('read');
  const { tools } = await client.listTools();
  assert.ok(tools.length > 5 && tools.every((t) => t.annotations!.readOnlyHint));
  const r: any = await client.callTool({ name: 'publish_post', arguments: { postId: 'x' } }).catch((e) => ({ isError: true, e }));
  assert.ok(r.isError);
});
