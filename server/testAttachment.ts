import { notAFile, PROBLEM_LIMIT, SERVER_ERROR_LIMIT, TEST_LIMIT } from '../shared/defaults';
import { HTTP_PART } from '../shared/http';
import type { Attachment } from '../shared/types';

// A failing test from the Tests tab, attached to a message. The text is what the user's own tab
// showed, so it comes from the client; the server keeps the shape honest and the size bounded,
// since it goes into every later prompt of the chat. Pure.

const ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** A project-relative path, the only kind the Tests tab names. */
const relativeFile = (f: string) => !!f && !f.startsWith('/') && !/^[a-zA-Z]:/.test(f) && !f.split(/[\\/]/).includes('..') && !/[<>\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(f);

/** A test attachment as a client sent it, checked and capped, or null when it is not one the tab could have made. */
export function cleanTestFailure(a: Attachment): Attachment | null {
  if (a.kind !== 'test') return a;
  const { id, runner, file, titles: name, line, message, stack } = a as Record<string, unknown>;
  if (typeof id !== 'string' || (runner !== 'vitest' && runner !== 'playwright' && runner !== 'pytest' && runner !== 'bun' && runner !== 'custom')) return null;
  if (typeof file !== 'string' || !relativeFile(file) || typeof message !== 'string') return null;
  if (!Array.isArray(name) || !name.length || !name.every((n) => typeof n === 'string')) return null;
  if (line !== undefined && !(typeof line === 'number' && Number.isInteger(line) && line > 0)) return null;
  if (stack !== undefined && typeof stack !== 'string') return null;
  let cut = a.cut === true || name.length > TEST_LIMIT.name || message.length > TEST_LIMIT.message || (stack?.length ?? 0) > TEST_LIMIT.stack;
  const names = (name as string[]).slice(0, TEST_LIMIT.name).map((n) => {
    if (n.length > TEST_LIMIT.title) cut = true;
    return n.replace(ONE_LINE, ' ').slice(0, TEST_LIMIT.title);
  });
  const clean: Attachment = {
    kind: 'test',
    id: id.slice(0, 100),
    runner,
    file: file.replace(ONE_LINE, ' ').slice(0, 1000),
    titles: names,
    ...(line !== undefined && { line }),
    message: message.slice(0, TEST_LIMIT.message),
    ...(stack && { stack: stack.slice(0, TEST_LIMIT.stack) }),
  };
  return cut ? { ...clean, cut: true } : clean;
}

/** A problem as a client sent it (the Problems tab), checked and capped, or null when it is not one the tab could have made. */
export function cleanProblem(a: Attachment): Attachment | null {
  if (a.kind !== 'problem') return a;
  const { id, tool, file, line, column, severity, rule, message } = a as Record<string, unknown>;
  if (typeof id !== 'string' || (tool !== 'tsc' && tool !== 'eslint' && tool !== 'ruff' && tool !== 'custom')) return null;
  if (typeof file !== 'string' || !(relativeFile(file) || (notAFile(file) && file.length <= 300 && !/[<>\u0000-\u001f]/.test(file)))) return null;
  if (severity !== 'error' && severity !== 'warning' && severity !== 'note') return null;
  const whole = (n: unknown) => n === undefined || (typeof n === 'number' && Number.isInteger(n) && n > 0);
  if (!whole(line) || !whole(column) || typeof message !== 'string' || (rule !== undefined && typeof rule !== 'string')) return null;
  const cut = a.cut === true || message.length > PROBLEM_LIMIT.message || (typeof rule === 'string' && rule.length > PROBLEM_LIMIT.rule);
  const clean: Attachment = {
    kind: 'problem',
    id: id.slice(0, 100),
    tool,
    file: file.replace(ONE_LINE, ' ').slice(0, 1000),
    ...(line !== undefined && { line: line as number }),
    ...(column !== undefined && { column: column as number }),
    severity,
    ...(rule && { rule: rule.replace(ONE_LINE, ' ').slice(0, PROBLEM_LIMIT.rule) }),
    message: message.slice(0, PROBLEM_LIMIT.message),
  };
  return cut ? { ...clean, cut: true } : clean;
}

/** A dev server error as a client sent it (the Terminal tab's Errors view), checked and capped, or null when it is not one. */
export function cleanServerError(a: Attachment): Attachment | null {
  if (a.kind !== 'server_error') return a;
  const { id, title, text, count } = a as Record<string, unknown>;
  if (typeof id !== 'string' || typeof title !== 'string' || !title.trim() || typeof text !== 'string') return null;
  if (count !== undefined && !(typeof count === 'number' && Number.isInteger(count) && count > 0)) return null;
  const cut = a.cut === true || title.length > SERVER_ERROR_LIMIT.title || text.length > SERVER_ERROR_LIMIT.text;
  const clean: Attachment = {
    kind: 'server_error',
    id: id.slice(0, 100),
    title: title.replace(ONE_LINE, ' ').slice(0, SERVER_ERROR_LIMIT.title),
    text: text.slice(0, SERVER_ERROR_LIMIT.text),
    ...(count !== undefined && { count }),
  };
  return cut ? { ...clean, cut: true } : clean;
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** A request and its response as a client sent them (the API tab), checked and capped, or null when it is not one. */
export function cleanHttpExchange(a: Attachment): Attachment | null {
  if (a.kind !== 'http') return a;
  const { id, method, path, status, request, response, serverErrors } = a as Record<string, unknown>;
  if (typeof id !== 'string' || typeof method !== 'string' || !HTTP_METHODS.has(method)) return null;
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(path)) return null;
  if (status !== undefined && !(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 999)) return null;
  if (typeof request !== 'string' || typeof response !== 'string' || (serverErrors !== undefined && typeof serverErrors !== 'string')) return null;
  const cut = a.cut === true || [request, response, serverErrors ?? ''].some((t) => t.length > HTTP_PART);
  const clean: Attachment = {
    kind: 'http',
    id: id.slice(0, 100),
    method,
    path,
    ...(status !== undefined && { status }),
    request: request.slice(0, HTTP_PART),
    response: response.slice(0, HTTP_PART),
    ...(serverErrors && { serverErrors: serverErrors.slice(0, HTTP_PART) }),
  };
  return cut ? { ...clean, cut: true } : clean;
}

/** A chart as a client sent it (the Files tab's chart view), checked and capped, or null when it is not one. */
export function cleanChart(a: Attachment): Attachment | null {
  if (a.kind !== 'chart') return a;
  const { id, path, sheet, type, x, ys, summary } = a as Record<string, unknown>;
  if (typeof id !== 'string' || typeof path !== 'string' || !relativeFile(path)) return null;
  if (type !== 'line' && type !== 'bar' && type !== 'scatter') return null;
  if (typeof x !== 'string' || typeof summary !== 'string' || (sheet !== undefined && typeof sheet !== 'string')) return null;
  if (!Array.isArray(ys) || !ys.length || !ys.every((y) => typeof y === 'string')) return null;
  const oneLine = (t: string, n: number) => t.replace(ONE_LINE, ' ').slice(0, n);
  const cut = a.cut === true || summary.length > 4000 || ys.length > 5 || (ys as string[]).some((y) => y.length > 200) || x.length > 200;
  const clean: Attachment = {
    kind: 'chart',
    id: id.slice(0, 100),
    path,
    ...(sheet !== undefined && { sheet: oneLine(sheet, 100) }),
    type,
    x: oneLine(x, 200),
    ys: (ys as string[]).slice(0, 5).map((y) => oneLine(y, 200)),
    summary: summary.slice(0, 4000),
  };
  return cut ? { ...clean, cut: true } : clean;
}
