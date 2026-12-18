import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { ZipArchive } from 'archiver';
import sharp from 'sharp';
import * as unzipper from 'unzipper';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildComicEpub } from './comic-epub-builder';
import type { ComicPolicy } from './comic-policy';

const POLICY: ComicPolicy = { profileId: 'clara', bookDirection: null, defaultDirection: null };

let root: string;
let manga: string;
let counter = 0;

function image(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .png()
    .toBuffer();
}

async function writeCbz(entries: [string, Buffer | string][]): Promise<string> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise((resolve) => archive.on('end', resolve));
  for (const [name, body] of entries) archive.append(body, { name });
  await archive.finalize();
  await ended;
  const path = join(root, `fixture-${++counter}.cbz`);
  await writeFile(path, Buffer.concat(chunks));
  return path;
}

async function build(sourcePath: string, policy: ComicPolicy = POLICY) {
  const outPath = join(root, `out-${++counter}.epub`);
  const result = await buildComicEpub({ sourcePath, policy, identifierSeed: 'seed' }, outPath);
  const files = (await unzipper.Open.file(outPath)).files;
  const read = async (name: string) => files.find((file) => file.path === name)!.buffer();
  return { outPath, result, files, read, opf: (await read('OEBPS/content.opf')).toString('utf-8') };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'bookorbit-comic-builder-'));
  manga = await writeCbz([
    ['p10.png', await image(300, 450)],
    ['p2.png', await image(2400, 1600)],
    ['p1.png', await image(2000, 3000)],
    [
      'ComicInfo.xml',
      '<ComicInfo><Series>Fixture</Series><Number>3</Number><Manga>YesAndRightToLeft</Manga><LanguageISO>ja</LanguageISO></ComicInfo>',
    ],
  ]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('buildComicEpub', () => {
  it('writes a stored fixed-layout EPUB with pages fitted to the screen, in reading order', async () => {
    const { result, files, read, opf } = await build(manga);

    expect(result).toEqual({ pages: 3, direction: 'rtl' });
    expect(files[0]!.path).toBe('mimetype');
    expect(files.every((file) => file.compressionMethod === 0)).toBe(true);
    expect(opf).toContain('<meta property="rendition:layout">pre-paginated</meta>');
    expect(opf).toContain('<spine page-progression-direction="rtl">');
    expect(opf).toContain('<dc:title>Fixture 3</dc:title>');
    expect(opf).toContain('<dc:language>ja</dc:language>');

    const sizes: (number | undefined)[][] = [];
    for (const page of [1, 2, 3]) {
      const { width, height, channels } = await sharp(await read(`OEBPS/images/page-000${page}.jpg`)).metadata();
      sizes.push([width, height, channels]);
    }
    expect(sizes).toEqual([
      [965, 1448, 1],
      [1072, 715, 1],
      [300, 450, 1],
    ]);
  });

  it('keeps colour for a colour screen and lets the book direction override ComicInfo', async () => {
    const { result, read, opf } = await build(manga, { ...POLICY, profileId: 'libra-colour', bookDirection: 'ltr' });

    expect(result.direction).toBe('ltr');
    expect(opf).toContain('<spine page-progression-direction="ltr">');
    expect((await sharp(await read('OEBPS/images/page-0001.jpg')).metadata()).channels).toBe(3);
  });

  it('builds the same bytes from the same content, whatever the file is called', async () => {
    const plain = await writeCbz([['a.png', await image(100, 150)]]);
    const renamed = join(root, 'renamed.cbz');
    await writeFile(renamed, await readFile(plain));
    const first = await build(plain);

    expect(first.opf).toContain('<dc:title>Comic</dc:title>');
    expect(await readFile((await build(renamed)).outPath)).toEqual(await readFile(first.outPath));
  });

  it('fails naming the page that cannot be read', async () => {
    const broken = await writeCbz([
      ['1.png', await image(100, 150)],
      ['2.png', 'not an image'],
    ]);
    await expect(build(broken)).rejects.toThrow(/Page 2 \(2\.png\) failed/);
  });
});
