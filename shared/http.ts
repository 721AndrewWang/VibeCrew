// A request to the dev server and what came back (the API tab, a bot's api_request), and how they
// read as text: the same for the attachment the tab makes and for what a bot is told. Pure.

import type { ServerError } from './types';

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type Method = (typeof METHODS)[number];

export interface ApiRequest {
  method: Method;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ApiResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  /** The body as text, cut at 1 MB; a binary one is described, not shown. */
  body: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  ms: number;
}

export interface ApiExchange {
  request: ApiRequest;
  response?: ApiResponse;
  /** Why no response came (refused by the server, timed out). */
  error?: string;
  /** What the dev server printed while the request ran. */
  errors: ServerError[];
}

/** Headers whose values are credentials: shown as "(hidden)" wherever an exchange becomes text for a prompt. */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const header = (k: string, v: string) => `${k}: ${SECRET_HEADER.test(k) ? '(hidden)' : v}`;

/** The request as it would read on the wire: first line, headers (credentials hidden), body. */
export function requestText(r: ApiRequest): string {
  const head = [`${r.method} ${r.path}`, ...Object.entries(r.headers).map(([k, v]) => header(k, v))].join('\n');
  return r.body ? `${head}\n\n${r.body}` : head;
}

/** The response as it would read on the wire (credentials hidden), with a note when its body was cut. */
export function responseText(r: ApiResponse): string {
  const head = [`HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ''}`, ...r.headers.map(([k, v]) => header(k, v))].join('\n');
  const body = r.truncated ? `${r.body}\n(cut after ${r.size} bytes)` : r.body;
  return body ? `${head}\n\n${body}` : head;
}

/** What one part of an attachment may hold (server/testAttachment cuts there too). */
export const HTTP_PART = 8000;

/** "Name: value" lines as headers (the API tab's box, a bot's headers); lines without a name and a colon are left out. */
export function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
