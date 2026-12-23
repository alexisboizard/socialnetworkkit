import { config } from '../config.ts';
import { UserError } from '../errors.ts';
import { call } from './http.ts';

const NET = 'Meta';
const graph = (path: string) => `${config.urls.facebookGraph}/${config.graphVersion}/${path}`;

export function facebookDialogUrl(params: Record<string, string>) {
  // Avec une configuration (Login for Business), sans ce réglage Meta peut ignorer response_type=code.
  if (params.config_id) params.override_default_response_type = 'true';
  return `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${new URLSearchParams({ ...params, response_type: 'code' })}`;
}

/** Échange le code contre les Pages autorisées qui conviennent, ou explique ce qui manque. */
export async function authorizedPages(o: {
  id: string; secret: string; code: string; redirectUri: string; fields: string; required: string[];
  usable: (page: any) => boolean; noPage: string; unusable: (names: string) => string;
}): Promise<any[]> {
  const app = { client_id: o.id, client_secret: o.secret };
  const first = await call(NET, graph('oauth/access_token'), { query: { ...app, redirect_uri: o.redirectUri, code: o.code } });
  // Selon la configuration, Meta rend un jeton court à prolonger, ou un jeton système déjà permanent.
  const long = first.expires_in
    ? await call(NET, graph('oauth/access_token'), { query: { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: first.access_token } })
    : first;
  const pages: any[] = (await call(NET, graph('me/accounts'), { query: { fields: o.fields, limit: 100 }, token: long.access_token })).data ?? [];
  if (pages.some(o.usable)) return pages.filter(o.usable);

  // me/accounts oublie parfois des Pages pourtant autorisées (portefeuille business) : le jeton, lui, les connaît.
  const { data: token } = await call(NET, graph('debug_token'), { query: { input_token: long.access_token }, token: `${o.id}|${o.secret}` });
  const granted: string[] = token?.scopes ?? [];
  const pageIds = new Set<string>((token?.granular_scopes ?? [])
    .filter((g: any) => g.scope.startsWith('pages_')).flatMap((g: any) => g.target_ids ?? []));
  for (const id of pageIds) {
    if (pages.some((page) => page.id === id)) continue;
    const page = await call(NET, graph(id), { query: { fields: o.fields }, token: long.access_token }).catch(() => null);
    if (page) pages.push(page);
  }
  if (pages.some(o.usable)) return pages.filter(o.usable);

  const missing = o.required.filter((scope) => !granted.includes(scope));
  if (missing.length) {
    throw new UserError(`Meta n'a pas accordé ces autorisations : ${missing.join(', ')}. Ajoute-les à la configuration Facebook Login for Business, puis reconnecte-toi.`);
  }
  throw new UserError(pages.length ? o.unusable(pages.map((page) => `« ${page.name} »`).join(', ')) : o.noPage);
}
