// The API tab and a bot's api_request: an HTTP request to the project's own dev server, and its
// response with the errors the server printed meanwhile (server/devserver errorsAfter). Crew sends
// it, so it must reach nothing else: the dev server's address comes from the project's own output,
// so it is checked to be on this machine and to be a port the dev server's processes listen on
// (a request from Crew itself to Crew's own API would be taken as the user's). The request names
// a path, never a host, and a redirect is not followed.

import { type ApiExchange, type ApiRequest, type ApiResponse, METHODS, type Method, responseText } from '../shared/http';
import { devServer } from './devserver';
import { DEV_REQUEST_HEADER, listensInTree } from './hardening/fence';
import { serverErrorsText } from './logErrors';
import { devCommand, getProject, HttpError } from './projects';
import { settings } from './store';
import { untrusted } from './untrusted';

const MAX_BODY = 1024 * 1024;
const MAX_RESPONSE = 1024 * 1024;
/** How long a request may take in all, headers and body (CREW_REQUEST_TIMEOUT_MS for tests). */
const timeoutMs = () => Number(process.env.CREW_REQUEST_TIMEOUT_MS) || 30_000;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
/** The connection's own headers: Crew's request sets them. */
const DROPPED = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-connection', DEV_REQUEST_HEADER]);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);
const TEXT_TYPE = /^(text\/|application\/(json|[\w.+-]*\+json|xml|[\w.+-]*\+xml|javascript|x-www-form-urlencoded|graphql)|image\/svg)/i;

function isJson(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/** A request as the tab or a bot sent it, checked; throws 400 for one it could not have made. */
export function checkRequest(input: { method?: unknown; path?: unknown; headers?: unknown; body?: unknown }): ApiRequest {
  const method = String(input.method ?? '').toUpperCase() as Method;
  if (!METHODS.includes(method)) throw new HttpError(400, `The method must be one of ${METHODS.join(', ')}`);
  const path = input.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(path))
    throw new HttpError(400, 'The path must start with / and name a page of the dev server (no host, no spaces)');
  const headers: Record<string, string> = {};
  if (input.headers !== undefined) {
    if (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers)) throw new HttpError(400, 'Headers must be names and values');
    const entries = Object.entries(input.headers as Record<string, unknown>);
    if (entries.length > 50) throw new HttpError(400, 'At most 50 headers');
    for (const [name, value] of entries) {
      if (!HEADER_NAME.test(name) || typeof value !== 'string' || value.length > 8000 || /[\r\n\u0000]/.test(value))
        throw new HttpError(400, `Header ${name.slice(0, 40)} is not one that can be sent`);
      if (!DROPPED.has(name.toLowerCase())) headers[name] = value;
    }
  }
  const body = input.body;
  if (body !== undefined && body !== '') {
    if (typeof body !== 'string') throw new HttpError(400, 'The body must be text');
    if (method === 'GET' || method === 'HEAD') throw new HttpError(400, `A ${method} request has no body`);
    if (Buffer.byteLength(body) > MAX_BODY) throw new HttpError(400, 'The body is too large (at most 1 MB)');
    return { method, path, headers, body };
  }
  return { method, path, headers };
}

/** The URL of `path` on the dev server at `base`, refused unless both stay on this machine and on that server. */
export function targetUrl(base: string, path: string): string {
  const origin = new URL(base);
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') throw new HttpError(409, "The dev server's address isn't a web address");
  if (origin.username || origin.password) throw new HttpError(409, "The dev server's address carries a user name or password; Crew doesn't send requests to such an address");
  if (!LOOPBACK.has(origin.hostname)) throw new HttpError(409, `The dev server says it is at ${origin.host}, which is not on this machine; Crew only sends requests to this machine`);
  const url = new URL(path, origin);
  if (url.origin !== origin.origin) throw new HttpError(400, "The path leaves the dev server's address");
  return url.href;
}

/** Sends the request to the project's running dev server. */
export async function sendRequest(projectId: string, input: Parameters<typeof checkRequest>[0]): Promise<ApiExchange> {
  const project = getProject(projectId);
  if (!devCommand(project)) throw new HttpError(409, 'This project has no dev server (no dev or start script), so there is no API to send requests to');
  const request = checkRequest(input);
  const ds = devServer(projectId);
  const base = ds.state.status === 'running' ? ds.state.url : undefined;
  if (!base) throw new HttpError(409, 'The dev server is not running: start it first');
  const href = targetUrl(base, request.path);
  const url = new URL(href);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  // Not a port of Crew's own (its API, the gateway, the broker): only the dev server's processes may be listening there, on any address.
  const pid = ds.pid();
  const helper = ds.listener();
  const listens = pid ? listensInTree(port, pid, undefined, helper ? [helper] : []) : false;
  if (listens === false || (listens === null && port === settings.get().port))
    throw new HttpError(409, `Port ${port} is not the dev server's own: Crew sends requests only to a port the dev server listens on`);

  const mark = ds.mark();
  const started = Date.now();
  const deadline = started + timeoutMs();
  let response: ApiResponse | undefined;
  let error: string | undefined;
  try {
    // The marker comes last, so no header given can replace it: Crew's own API refuses a request that carries it (hardening/fence).
    const headers: Record<string, string> = { ...request.headers, [DEV_REQUEST_HEADER]: '1' };
    // A JSON body with no Content-Type would go as text/plain, and a JSON parser on the server would skip it.
    if (request.body && !Object.keys(request.headers).some((k) => k.toLowerCase() === 'content-type') && isJson(request.body)) headers['Content-Type'] = 'application/json';
    const r = await fetch(href, { method: request.method, headers, body: request.body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs()) });
    const type = r.headers.get('content-type') || '';
    const binary = !!type && !TEXT_TYPE.test(type);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    let readError: string | undefined;
    const reader = r.body?.getReader();
    while (reader) {
      // A body still coming at the deadline (a stream, a long poll) is cut there: what came is kept.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((res) => (timer = setTimeout(() => res(null), Math.max(0, deadline - Date.now()))));
      const next = await Promise.race([reader.read().catch((e: Error) => e), late]);
      clearTimeout(timer);
      if (next === null || next instanceof Error) {
        // Cut at the deadline, or broken off by the server: what came is kept, and a break is said.
        truncated = true;
        if (next instanceof Error) readError = `The response broke off: ${(next as Error & { cause?: { code?: string } }).cause?.code || next.message}`;
        void reader.cancel().catch(() => {});
        break;
      }
      const { done, value } = next;
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        truncated = true;
        chunks.push(value.subarray(0, value.length - (size - MAX_RESPONSE)));
        size = MAX_RESPONSE;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    response = {
      status: r.status,
      statusText: r.statusText,
      headers: [...r.headers.entries()],
      body: binary ? `(${type}, ${bytes.length} bytes${truncated ? ' or more' : ''}: not shown)` : bytes.toString('utf8'),
      size: bytes.length,
      truncated,
      binary,
      ms: Date.now() - started,
    };
    if (readError) error = readError;
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    error = err.name === 'TimeoutError' ? `No response within ${timeoutMs() / 1000} s` : `The request failed: ${err.cause?.code || err.message}`;
  }
  const errors = await ds.errorsAfter(mark);
  return { request, ...(response && { response }), ...(error && { error }), errors };
}

/** What a bot is told about a request it sent (api_request): the outcome, the response, and the server's errors meanwhile, the project's text untrusted. */
export function exchangeText(ex: ApiExchange): string {
  const what = `${ex.request.method} ${ex.request.path}`;
  const lines = ex.response
    ? [
        // The status text is the server's own words: it comes inside the block, with the rest of the response.
        `${what} → ${ex.response.status} (${ex.response.ms} ms, ${ex.response.size} bytes)`,
        untrusted('http-response', responseText({ ...ex.response, body: ex.response.body.length > 8000 ? `${ex.response.body.slice(0, 8000)}…` : ex.response.body })),
      ]
    : [`${what} → no response: ${ex.error ?? 'unknown'}`];
  if (ex.response && ex.error) lines.push(ex.error);
  lines.push(ex.errors.length ? serverErrorsText(ex.errors, "in the dev server's output while it ran") : "No errors in the dev server's output while it ran.");
  return lines.join('\n');
}
