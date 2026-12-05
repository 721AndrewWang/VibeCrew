import crypto from 'node:crypto';
import type http from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { isTailscaleIp, lanAddress } from './config';
import { settings } from './store';

/** The cookie holding the access token in a browser. */
export const COOKIE = 'vc_token';

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isLoopback(req: http.IncomingMessage) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function hostname(host: string | undefined): string {
  if (!host) return '';
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.split(':')[0];
}

function isLocalHostname(h: string) {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}

/** Rejects Host headers other than this machine (guards against DNS rebinding). */
export function hostAllowed(host: string | undefined): boolean {
  const h = hostname(host);
  if (isLocalHostname(h)) return true;
  if (!settings.get().lanEnabled) return false;
  // Tailscale: the tailnet address, or its MagicDNS name (also what `tailscale serve` forwards).
  return h === lanAddress() || /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(\.\d+)?$/.test(h) || h.endsWith('.local') || isTailscaleIp(h) || h.endsWith('.ts.net');
}

const matches = (t: string | undefined | null): boolean => !!t && safeEqual(t, settings.get().token);

/** The token in the request's ?token= link, when it is this Crew's. */
export function linkToken(req: http.IncomingMessage): boolean {
  try {
    return matches(new URL(req.url || '/', 'http://x').searchParams.get('token'));
  } catch {
    return false;
  }
}

/**
 * A Cookie header without Crew's access cookie. Cookies aren't kept apart by port, so a browser
 * that holds it for this machine sends it to every server here, a previewed dev server too: the
 * preview proxy passes on what remains.
 */
export function withoutAccessCookie(header: string | undefined): string | undefined {
  if (!header) return header;
  const kept = header
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && p.slice(0, p.indexOf('=') < 0 ? p.length : p.indexOf('=')).trim() !== COOKIE);
  return kept.length ? kept.join('; ') : undefined;
}

/**
 * Whether the request carries this Crew's token. A header decides alone (the desktop app's). Else
 * the cookie or the ?token= link, each on its own: a browser may hold another Crew's cookie (another
 * port here, cookies don't keep ports apart) or one from before the token changed, and the link must
 * still work then.
 */
export function validToken(req: http.IncomingMessage): boolean {
  const header = req.headers['x-crew-token'];
  if (typeof header === 'string' && header) return matches(header);
  // A cookie goes along whatever page asks, and a page on another port of this machine (a previewed
  // dev server) is the same site: only Crew's own pages, or a link the user opened, may use it.
  const site = req.headers['sec-fetch-site'];
  const cookieOk = matches(parseCookies(req.headers.cookie)[COOKIE]) && (!site || site === 'same-origin' || site === 'none');
  return cookieOk || linkToken(req);
}

function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function setCookie(res: Response) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(settings.get().token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`);
}

/** Answered without the token: the desktop app's "is a Crew server on this port" probe, and the icons (a browser asks for them on the sign-in page too). */
const OPEN_PATHS = new Set(['/api/health', '/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest']);
const OPEN = (req: Request) => (req.method === 'GET' || req.method === 'HEAD') && OPEN_PATHS.has(req.path);

/**
 * Every request needs the access token, from this machine too: a loopback connection says nothing
 * about who asks. The project's code Crew runs (server/jail) may reach this port through any relay
 * on this machine (the user's own proxy, an SSH forward, a browser it drives), which the agent fence
 * can't see past; it can't read the token (Crew's data is hidden from it). The desktop app sends the
 * token in a header to this origin only; a browser gets a cookie from the ?token= link Crew prints
 * at start, or that the desktop's tray opens (Open in Browser).
 */
export function guard(req: Request, res: Response, next: NextFunction) {
  if (!hostAllowed(req.headers.host)) {
    res.status(403).send('Forbidden host');
    return;
  }
  const isApi = req.path.startsWith('/api/');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
    res.status(403).json({ error: 'Cross-site request rejected' });
    return;
  }
  if (OPEN(req)) return next();
  if (validToken(req)) {
    if (!isApi && linkToken(req)) {
      setCookie(res);
      const url = new URL(req.originalUrl, 'http://x');
      url.searchParams.delete('token');
      res.redirect(url.pathname + url.search);
      return;
    }
    return next();
  }
  if (isApi) {
    res.status(401).json({ error: 'Access token required' });
    return;
  }
  const local = isLoopback(req) && isLocalHostname(hostname(req.headers.host));
  const how = local
    ? 'Open Crew from its desktop app (or its tray menu: Open in Browser), or with the <b>Local</b> link Crew printed when it started: it carries the access token and sets a cookie, so you need it once per browser.'
    : "On your computer, open Crew's Settings → Phone access and scan the QR code or use the link there.";
  res
    .status(401)
    .type('html')
    .send(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Crew</title><body style="font-family:system-ui;padding:40px;text-align:center"><h2>Access link required</h2><p>${how}</p></body>`,
    );
}

export function wsAllowed(req: http.IncomingMessage): boolean {
  return hostAllowed(req.headers.host) && sameOrigin(req) && validToken(req);
}
