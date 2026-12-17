import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { rm, stat } from 'fs/promises';
import { basename, extname, join, resolve } from 'path';
import { parseArgs } from 'util';

import { buildComicEpub } from '../modules/kobo/services/comic/comic-epub-builder';
import { parseComicDirection } from '../modules/kobo/services/comic/comic-policy';
import { KOBO_COMIC_PROFILE_IDS, isKoboComicProfileId } from '../modules/kobo/services/comic/comic-profiles';

/** Builds the Kobo copy of a CBZ outside the server, to check it on a device or time a long volume. */
async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: 'string', default: 'libra-colour' },
      direction: { type: 'string' },
      spans: { type: 'boolean', default: false },
      out: { type: 'string', default: '.' },
    },
  });
  const source = positionals[0];
  if (!source || !isKoboComicProfileId(values.profile)) {
    console.error(
      `usage: pnpm kobo:comic-sample <file.cbz> [--profile ${KOBO_COMIC_PROFILE_IDS.join('|')}] [--direction ltr|rtl] [--spans] [--out dir]`,
    );
    process.exit(1);
  }
  const sourcePath = resolve(source);
  const policy = {
    profileId: values.profile,
    koboSpans: values.spans,
    bookDirection: parseComicDirection(values.direction),
    defaultDirection: null,
  };
  const outPath = join(
    resolve(values.out),
    `${basename(sourcePath, extname(sourcePath))}.${policy.profileId}${policy.koboSpans ? '.spans' : ''}.epub`,
  );
  await rm(outPath, { force: true });
  const startedAt = Date.now();
  const result = await buildComicEpub(
    {
      sourcePath,
      policy,
      identifierSeed: `${sourcePath}:${JSON.stringify(policy)}`,
      onPage: (done, total) => {
        if (done % 25 === 0 || done === total) process.stdout.write(`\r${done}/${total} pages`);
      },
    },
    outPath,
  );
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(outPath)) digest.update(chunk);
  const sourceBytes = (await stat(sourcePath)).size;
  const outputBytes = (await stat(outPath)).size;
  process.stdout.write('\n');
  console.log(
    JSON.stringify(
      {
        outPath,
        pages: result.pages,
        direction: result.direction,
        durationMs: Date.now() - startedAt,
        sourceMb: +(sourceBytes / 1048576).toFixed(1),
        outputMb: +(outputBytes / 1048576).toFixed(1),
        sha256: digest.digest('hex'),
        peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
