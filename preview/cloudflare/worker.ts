// Cloudflare Worker in front of the built site (dist/). It reproduces what public/.htaccess gave the
// site on Hostinger: canonical https://alarifgeneralhospital.com, the site under /site, the moved
// Request and Departments pages, each route answered from its prerendered HTML, and a real 404 that
// still shows the app's not-found page. Hashed build assets bypass the Worker (run_worker_first in
// wrangler.jsonc) and take their headers from public/_headers.

interface AssetFetcher {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface Env {
  ASSETS: AssetFetcher;
}

const CANONICAL_HOST = 'alarifgeneralhospital.com';
const PRODUCTION_HOSTS = new Set([CANONICAL_HOST, `www.${CANONICAL_HOST}`]);

// /site, /site/visit, /site/services/hijama and so on, with or without a trailing slash.
const SITE_ROUTE = /^\/(site(?:\/[^/]+)*)\/?$/;
const PRIVATE_FILE = /^\/(?:\.ftp-deploy-sync-state\.json|\.htaccess)$/;

const TYPE_BY_FILE: Array<[RegExp, string]> = [
  [/^\/llms(?:-full)?\.txt$/, 'text/plain; charset=utf-8'],
  [/\.webmanifest$/i, 'application/manifest+json'],
];
// Hostinger's defaults for images; HTML always revalidates.
const IMAGE_CACHE = /\.(?:png|jpe?g|webp|avif|gif|svg|ico)$/i;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isProduction = PRODUCTION_HOSTS.has(url.hostname);
    const response = await withByteRange(request, await route(request, url, env, isProduction));
    return withSiteHeaders(response, url.pathname, isProduction);
  },
};

async function route(request: Request, url: URL, env: Env, isProduction: boolean): Promise<Response> {
  const origin = isProduction ? `https://${CANONICAL_HOST}` : url.origin;
  const path = url.pathname;

  // Scheme and host normalise together so there is one hop.
  if (url.protocol === 'http:' || (isProduction && url.hostname !== CANONICAL_HOST)) {
    const host = isProduction ? CANONICAL_HOST : url.host;
    return redirect(`https://${host}${path}${url.search}`);
  }

  if (path === '/') return redirect(`${origin}/site${url.search}`);

  // Visit requests moved onto the Visit page; the query (a chosen service) stays before the fragment.
  if (path === '/site/request' || path === '/site/request/') {
    return redirect(`${origin}/site/visit${url.search}#request`);
  }
  // The Departments page split into General and Unani; the browser keeps any #department fragment.
  if (path === '/site/departments' || path === '/site/departments/') {
    return redirect(`${origin}/site/general${url.search}`);
  }

  if (PRIVATE_FILE.test(path)) return notFound(request, env);

  const siteRoute = SITE_ROUTE.exec(path);
  if (siteRoute) {
    const page = await findAsset(request, env, `/prerendered/${siteRoute[1]}/index.html`);
    if (page) return page;
  }

  const exact = await findAsset(request, env, path);
  if (exact) return exact;

  return notFound(request, env);
}

async function findAsset(request: Request, env: Env, path: string): Promise<Response | null> {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = path;
  assetUrl.search = '';
  const response = await env.ASSETS.fetch(new Request(assetUrl, request));
  // 304 means the file exists and the client copy is current.
  return response.status === 404 ? null : response;
}

// Missing pages answer 404 with the app, which shows its not-found page (index.html carries noindex).
async function notFound(request: Request, env: Env): Promise<Response> {
  const app = await findAsset(new Request(request.url, { method: request.method }), env, '/index.html');
  return new Response(app?.body ?? 'Not found', {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

// The asset store always answers with the whole file, but Safari only plays video it can fetch in
// ranges, so a single `bytes=` range is cut from the file here (files are at most 25 MiB).
async function withByteRange(request: Request, response: Response): Promise<Response> {
  const range = request.headers.get('Range');
  if (request.method !== 'GET' || response.status !== 200 || !range) return markRangeable(response);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  // A malformed or multi-part Range is ignored and the whole file is sent, as RFC 9110 allows.
  if (!match || (!match[1] && !match[2])) return markRangeable(response);
  const body = await response.arrayBuffer();
  const size = body.byteLength;
  let start = Number(match[1]);
  let end = match[2] ? Number(match[2]) : size - 1;
  if (!match[1]) {
    start = Math.max(size - Number(match[2]), 0); // suffix range: the last N bytes
    end = size - 1;
  }
  const headers = new Headers(response.headers);
  headers.set('Accept-Ranges', 'bytes');
  if (start >= size || end < start) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.delete('Content-Length');
    return new Response(null, { status: 416, headers });
  }
  end = Math.min(end, size - 1);
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(body.slice(start, end + 1), { status: 206, headers });
}

function markRangeable(response: Response): Response {
  if (response.status !== 200) return response;
  const marked = new Response(response.body, response);
  marked.headers.set('Accept-Ranges', 'bytes');
  return marked;
}

function redirect(location: string): Response {
  return new Response(null, { status: 301, headers: { Location: location } });
}

function withSiteHeaders(response: Response, path: string, isProduction: boolean): Response {
  const result = new Response(response.body, response);
  const headers = result.headers;
  headers.set('Content-Security-Policy', 'upgrade-insecure-requests');
  const isHtml = (headers.get('Content-Type') ?? '').startsWith('text/html');
  if (isHtml) headers.set('Cache-Control', 'no-cache');
  if (response.status === 200 || response.status === 206 || response.status === 304) {
    const type = TYPE_BY_FILE.find(([pattern]) => pattern.test(path));
    if (type) headers.set('Content-Type', type[1]);
    if (IMAGE_CACHE.test(path)) headers.set('Cache-Control', 'public, max-age=604800');
  }
  // Test addresses (workers.dev, previews) must never be indexed alongside the real site.
  if (!isProduction) headers.set('X-Robots-Tag', 'noindex, nofollow');
  return result;
}
