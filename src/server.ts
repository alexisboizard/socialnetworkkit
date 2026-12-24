import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as accounts from './accounts.ts';
import { config } from './config.ts';
import { get } from './db.ts';
import { UserError } from './errors.ts';
import * as inbox from './inbox.ts';
import { createMcpServer, postFields, SCOPES } from './mcp.ts';
import * as media from './media.ts';
import * as oauth from './oauth.ts';
import { consentPage, loginPage, messagePage, privacyPage, termsPage, uploadPage } from './pages.ts';
import * as posts from './posts.ts';
import { safeEqual, sha256, sign, verify } from './util.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const secure = config.publicUrl.startsWith('https:');
const COOKIE = 'snk_session';
const SESSION_SECONDS = 30 * 86400;
// Change avec le mot de passe : le modifier ferme toutes les sessions.
const passwordMark = sha256(`session:${config.appSecret}:${config.adminPassword}`).slice(0, 16);

function signedIn(req: Request): boolean {
  const cookie = req.headers.cookie?.split('; ').find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  return verify<{ mark: string }>('session', cookie)?.mark === passwordMark;
}
const openSession = (res: Response) => res.cookie(COOKIE, sign('session', { mark: passwordMark }, SESSION_SECONDS),
  { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_SECONDS * 1000 });
/** Chemin interne uniquement, pour ne pas servir de rebond vers un autre site. */
const localPath = (value: unknown) => (typeof value === 'string' && /^\/(?![/\\])/.test(value) ? value : '/');
const requireSession = (req: Request, res: Response, next: NextFunction) =>
  signedIn(req) ? next() : req.path.startsWith('/api') || req.baseUrl === '/api'
    ? void res.status(401).json({ error: 'Session expirée. Reconnecte-toi.' })
    : res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
/** Refuse les écritures lancées par un autre site. */
const sameOrigin = (req: Request, res: Response, next: NextFunction) => {
  const { origin, host } = req.headers;
  if (req.method !== 'GET' && origin && (!URL.canParse(origin) || new URL(origin).host !== host)) return void res.status(403).json({ error: 'Origine refusée.' });
  next();
};

/** Un navigateur demande du HTML ; le tableau de bord et les assistants (curl) attendent du JSON. */
const wantsPage = (req: Request) => Boolean(req.get('accept')?.includes('text/html'));

const upload = multer({
  storage: multer.diskStorage({ destination: config.mediaDir, filename: (_r, _f, done) => done(null, media.tempPath().split(/[\\/]/).pop()!) }),
  limits: { fileSize: config.maxUploadBytes, files: 35 },
}).array('files');

async function importUploads(req: Request) {
  const results = await Promise.allSettled((req.files as Express.Multer.File[] ?? []).map((f) => media.importFile(f.path, Buffer.from(f.originalname, 'latin1').toString('utf8'))));
  const failure = results.find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
  if (!results.length) throw new UserError('Aucun fichier reçu.');
  return results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof media.importFile>>>).value);
}

export const app = express();
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' https: blob:; media-src 'self' blob: https:; frame-ancestors 'none'; base-uri 'none'",
  });
  if (secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  res.locals.signedIn = signedIn(req);
  next();
});

app.get('/healthz', (_req, res) => { get('SELECT 1'); res.json({ ok: true }); });
app.get('/privacy', (_req, res) => { res.type('html').send(privacyPage()); });
app.get('/terms', (_req, res) => { res.type('html').send(termsPage()); });
app.use('/media', express.static(config.mediaDir, { dotfiles: 'ignore', index: false, maxAge: '1y', immutable: true }));
// Fichier de vérification de domaine fourni par TikTok (ou Meta).
app.use(express.static(join(config.dataDir, 'verification'), { index: false }));
app.use('/fonts/display.woff2', express.static(join(root, 'node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2')));
app.use('/fonts/text.woff2', express.static(join(root, 'node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2')));

// --- Accès des assistants ---
const mcpUrl = new URL(`${config.publicUrl}/mcp`);
app.use(mcpAuthRouter({
  provider: oauth.oauthProvider, issuerUrl: new URL(config.publicUrl), resourceServerUrl: mcpUrl, scopesSupported: SCOPES, resourceName: 'Social Network Kit',
  clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
}));
app.post('/mcp', requireBearerAuth({ verifier: oauth.oauthProvider, requiredScopes: ['read'], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) }),
  express.json({ limit: '1mb' }), async (req, res) => {
    const server = createMcpServer({ name: String(req.auth!.extra!.name), canWrite: req.auth!.scopes.includes('write') });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
app.all('/mcp', (_req, res) => { res.status(405).set('Allow', 'POST').json({ error: 'Utilise POST.' }); });

// --- Pages ---
const passwordLimit = rateLimit({ windowMs: 15 * 60_000, limit: 10, skipSuccessfulRequests: true, message: 'Trop d’essais. Réessaie dans 15 minutes.' });
const parseForm = express.urlencoded({ extended: false, limit: '20kb' });
const form: RequestHandler = (req, res, next) => parseForm(req, res, (error) => { req.body ??= {}; next(error); });
const passwordOk = (req: Request) => typeof req.body.password === 'string' && safeEqual(req.body.password, config.adminPassword);

app.get('/login', (req, res) => { res.type('html').send(loginPage(localPath(req.query.next))); });
app.post('/login', passwordLimit, sameOrigin, form, (req, res) => {
  const next = localPath(req.body.next);
  if (!passwordOk(req)) return void res.status(401).type('html').send(loginPage(next, 'Mot de passe incorrect.'));
  openSession(res).redirect(303, next);
});
app.post('/logout', sameOrigin, (_req, res) => { res.clearCookie(COOKIE).redirect(303, '/login'); });

app.post('/oauth/consent', passwordLimit, sameOrigin, form, (req, res) => {
  if (req.body.decision === 'allow' && !signedIn(req)) {
    if (!passwordOk(req)) {
      const claim = verify<{ redirectUri: string }>('consent', req.body.request);
      if (!claim) throw new UserError("Cette demande d'accès a expiré. Relance la connexion depuis ton assistant.");
      return void res.status(401).type('html').send(consentPage({
        name: String(req.body.name), destination: claim.redirectUri, request: req.body.request, signedIn: false, error: 'Mot de passe incorrect.',
      }));
    }
    openSession(res);
  }
  res.redirect(303, oauth.answerConsent(String(req.body.request), req.body.decision, req.body.access));
});

app.get('/connect/:platform', requireSession, (req, res) => {
  res.redirect(accounts.authorizeUrl(String(req.params.platform), String(req.query.profile)));
});
app.get('/connect/:platform/callback', requireSession, async (req, res) => {
  if (typeof req.query.code !== 'string') throw new UserError(`Connexion annulée. ${req.query.error_description ?? ''}`);
  await accounts.finishConnection(String(req.params.platform), req.query.code, String(req.query.state));
  void inbox.syncAll();
  res.redirect('/#connexions');
});

const requireUploadLink = (req: Request, _res: Response, next: NextFunction) => {
  if (!verify('upload', String(req.params.token))) throw new UserError("Ce lien d'envoi a expiré. Demande-en un nouveau.", 403);
  next();
};
app.get('/upload/:token', requireUploadLink, (_req, res) => { res.type('html').send(uploadPage()); });
app.post('/upload/:token', requireUploadLink, upload, async (req, res) => {
  const browser = wantsPage(req);
  try {
    const added = await importUploads(req);
    if (!browser) return void res.json(added);
    res.type('html').send(uploadPage(added.length > 1 ? `${added.length} fichiers reçus.` : 'Fichier reçu.'));
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    if (!browser) return void res.status(error.status).json({ error: error.message });
    res.status(error.status).type('html').send(uploadPage(undefined, error.message));
  }
});

// --- API du tableau de bord ---
const api = express.Router();
api.use(requireSession, sameOrigin, express.json({ limit: '1mb' }));
const postBody = z.object({ ...postFields, scheduledFor: z.string().nullable().optional(), profileId: z.string().optional() });
const text = z.object({ text: z.string().trim().min(1).max(2200) });
const id = (req: Request) => String(req.params.id);

api.get('/overview', (_req, res) => {
  res.json({ profiles: accounts.listProfiles(), accounts: accounts.listAccounts(), platforms: accounts.listPlatforms(), mcpUrl: mcpUrl.href });
});
api.post('/profiles', (req, res) => { res.json(accounts.createProfile(z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body).name)); });
api.delete('/accounts/:id', (req, res) => { accounts.disconnectAccount(id(req)); res.json({}); });
api.post('/accounts/:id/sync', async (req, res) => { res.json(await inbox.syncAccount(id(req))); });
api.get('/accounts/:id/tiktok', async (req, res) => { res.json(await accounts.tiktokOptions(id(req))); });
api.get('/accounts/:id/audio', async (req, res) => { res.json(await accounts.searchAudio(id(req), z.string().max(100).optional().parse(req.query.q))); });
api.get('/accounts/:id/best-times', (req, res) => { res.json(inbox.bestTimes(id(req))); });

api.get('/posts', (req, res) => {
  const { from, to, status } = req.query as Record<string, string | undefined>;
  res.json(posts.listPosts({ from, to, status, limit: 200 }));
});
api.post('/posts', (req, res) => { const { scheduledFor, ...p } = postBody.parse(req.body); res.json(posts.createPost({ ...p, scheduledFor: scheduledFor ?? undefined }, 'Tableau de bord')); });
api.patch('/posts/:id', (req, res) => { res.json(posts.updatePost(id(req), postBody.parse(req.body))); });
api.post('/posts/:id/publish', async (req, res) => { res.json(await posts.publishPost(id(req), { retryUncertain: req.body?.retryUncertain === true, waitMs: 1500 })); });
api.delete('/posts/:id', (req, res) => { posts.deletePost(id(req)); res.json({}); });

api.get('/media', (_req, res) => { res.json(media.listMedia(200)); });
api.post('/media', upload, async (req, res) => { res.json(await importUploads(req)); });
api.delete('/media/:id', async (req, res) => { await media.deleteMedia(id(req)); res.json({}); });

api.get('/comments', (req, res) => { res.json(inbox.listComments({ status: req.query.all ? 'all' : 'pending', limit: 100 })); });
api.post('/comments/:id/reply', async (req, res) => { await inbox.replyToComment(id(req), text.parse(req.body).text); res.json({}); });
api.post('/comments/:id/handled', (req, res) => { inbox.setCommentHandled(id(req), true); res.json({}); });
api.post('/comments/:id/hide', async (req, res) => { await inbox.hideComment(id(req), req.body.hidden === true); res.json({}); });
api.get('/conversations', (_req, res) => { res.json(inbox.listConversations({ limit: 100 })); });
api.get('/conversations/:id', (req, res) => { res.json(inbox.getConversation(id(req))); });
api.post('/conversations/:id/messages', async (req, res) => { res.json(await inbox.sendMessage(id(req), text.parse(req.body).text)); });

api.get('/stats', (req, res) => {
  const days = z.coerce.number().int().min(1).max(365).parse(req.query.days ?? 30);
  res.json({ accounts: inbox.getStats(days), top: inbox.topPosts(days, 15) });
});
api.get('/grants', (_req, res) => { res.json(oauth.listGrants()); });
api.post('/keys', (req, res) => {
  const { name, canWrite } = z.object({ name: z.string().trim().min(1).max(80), canWrite: z.boolean() }).parse(req.body);
  res.json(oauth.createApiKey(name, canWrite));
});
api.delete('/grants/:id', (req, res) => { oauth.revokeGrant(id(req)); res.json({}); });
app.use('/api', api);

app.get('/', requireSession);
app.use(express.static(join(root, 'public')));
app.use((_req, res) => { res.status(404).type('html').send(messagePage('Page introuvable', "Cette adresse n'existe pas.")); });

app.use((error: any, req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return void res.destroy();
  let status = 500;
  let message = 'Erreur interne. Consulte les journaux du serveur.';
  if (error instanceof UserError) ({ status, message } = error);
  else if (error instanceof z.ZodError) [status, message] = [400, error.issues.map((i) => `${i.path.join('.')} : ${i.message}`).join(', ')];
  else if (error instanceof multer.MulterError) [status, message] = [413, error.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop volumineux.' : error.message];
  else if (error?.status >= 400 && error.status < 500) [status, message] = [error.status, 'Requête invalide.'];
  else console.error(req.method, req.path, error);
  if (!wantsPage(req)) res.status(status).json({ error: message });
  else res.status(status).type('html').send(messagePage("Ça n'a pas marché", message));
});
