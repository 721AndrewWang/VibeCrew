// `node desktop/check-glibc.mjs 2.39 [folder]`: fails when a compiled module of the packaged app needs a
// newer C library than that. Such a module does not load on an older system: the app still starts there,
// but without what the module does (node-pty: a real terminal).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , most, folder = fileURLToPath(new URL('../release/linux-unpacked/resources/app/node_modules', import.meta.url))] = process.argv;
if (!/^2\.\d+$/.test(most ?? '')) throw new Error('Which C library? E.g. node desktop/check-glibc.mjs 2.39');

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
let checked = 0;
let bad = 0;
for (const f of fs.readdirSync(folder, { recursive: true })) {
  if (!f.endsWith('.node')) continue;
  const data = fs.readFileSync(path.join(folder, f));
  if (!data.subarray(0, 4).equals(ELF)) continue; // For macOS or Windows.
  checked++;
  // The versions it asks for are named in the file as they are.
  const needs = Math.max(0, ...[...data.toString('latin1').matchAll(/GLIBC_2\.(\d+)/g)].map((m) => Number(m[1])));
  const ok = needs <= Number(most.slice(2));
  if (!ok) bad++;
  console.log(`${ok ? 'ok ' : 'BAD'} ${f}: needs glibc 2.${needs}`);
}
if (!checked) throw new Error(`No compiled module in ${folder}`);
if (bad) {
  console.error(`Built for a newer system than one with glibc ${most}`);
  process.exit(1);
}
