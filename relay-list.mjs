// Writes the Tor relay list into the site.
import { mkdir, writeFile } from 'node:fs/promises';
import { torList } from './tor-lists.mjs';

await mkdir('public/tor/list', { recursive: true });
for (const name of ['consensus', 'microdescriptors']) {
  const body = await torList(name);
  if (!body) throw new Error(`No ${name}; the published site is left as it was.`);
  await writeFile(`public/tor/list/${name}`, body);
}
