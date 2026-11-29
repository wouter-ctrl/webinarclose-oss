import { readFile } from 'node:fs/promises';

/** "METHOD /path/:param" -> operationId, from openapi.yaml. */
export async function operationIds(file = 'openapi.yaml') {
  const out: Record<string, string> = {};
  let path = '', op = '';
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    const p = line.match(/^ {2}(\/\S+):$/);
    if (p) path = p[1]!.replace(/\{(\w+)\}/g, ':$1');
    if (/^\S/.test(line) && !line.startsWith('paths:')) path = '';
    const m = line.match(/^ {4}(get|post|put|patch|delete):$/);
    if (path && m) op = `${m[1]!.toUpperCase()} ${path}`;
    const id = line.match(/^ {6}operationId: (\S+)$/);
    if (path && op && id) out[op] = id[1]!;
  }
  return out;
}

/** "METHOD /path/:param" for every operation in openapi.yaml. */
export async function documentedRoutes(file = 'openapi.yaml'): Promise<string[]> {
  const spec = await readFile(file, 'utf8');
  const methods = new Set(['get', 'post', 'put', 'patch', 'delete']);
  const documented: string[] = [];
  let path = '';
  for (const line of spec.split('\n')) {
    const p = line.match(/^ {2}(\/\S+):$/);
    if (p) path = p[1]!.replace(/\{(\w+)\}/g, ':$1');
    const m = line.match(/^ {4}(\w+):$/);
    if (path && m && methods.has(m[1]!)) documented.push(`${m[1]!.toUpperCase()} ${path}`);
    if (/^\S/.test(line) && !line.startsWith('paths:')) path = '';
  }
  return documented;
}

export const API_PREFIXES = ['/v1/', '/live/', '/livekit/', '/billing/', '/stripe/', '/resend/', '/public/'];
export const servedRoutes = (routes: { method: string; path: string }[]) =>
  routes.filter((r) => r.method !== 'ALL' && API_PREFIXES.some((p) => r.path.startsWith(p))).map((r) => `${r.method} ${r.path.replace(/\{[^/]*\\\.(\w+)\}$/, '.$1')}`); // :id{regex\.ics} -> :id.ics
