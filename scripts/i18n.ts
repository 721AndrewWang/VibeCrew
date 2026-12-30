// `npm run i18n [-- <path>]`: what the Chinese interface lacks, for all of it or for the sources whose
// path contains <path>. The same checks run in tests/unit/i18n.test.ts.
import { problems, uiSources } from '../tests/helpers/uiTexts';

const only = process.argv.slice(2).find((a) => a !== '--') ?? '';
const files = uiSources().filter((f) => f.includes(only));
if (!files.length) {
  console.error(`No source of the interface has "${only}" in its path`);
  process.exit(1);
}
const found = problems(files);
for (const [what, list] of Object.entries(found)) {
  if (!list.length || (only && what === 'unused')) continue;
  console.log(`\n${what} (${list.length})`);
  for (const f of list) console.log(`  ${f.file}${f.line ? `:${f.line}` : ''}  ${JSON.stringify(f.text)}`);
}
console.log(
  Object.entries(found)
    .map(([what, list]) => `${what}: ${list.length}`)
    .join(', '),
);
