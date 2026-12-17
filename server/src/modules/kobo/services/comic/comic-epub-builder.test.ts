import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { ZipArchive } from 'archiver';
import sharp from 'sharp';
import * as unzipper from 'unzipper';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildComicEpub, parseComicInfoFields } from './comic-epub-builder';
import type { ComicPolicy } from './comic-policy';

const POLICY: ComicPolicy = { profileId: 'clara', koboSpans: false, bookDirection: null, defaultDirection: null };

let root: string;
let counter = 0;

async function image(width: number, height: number, format: 'png' | 'jpeg'): Promise<Buffer> {
  const base = sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } });
  return format === 'png' ? base.png().toBuffer() : base.jpeg().toBuffer();
}

async function writeCbz(entries: [string, Buffer | string][]): Promise<string> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve, reject) => {
    archive.on('end', resolve);
    archive.on('error', reject);
  });
  for (const [name, body] of entries) archive.append(body, { name });
  await archive.finalize();
  await ended;
  const path = join(root, `fixture-${++counter}.cbz`);
  await writeFile(path, Buffer.concat(chunks));
  return path;
}

async function build(sourcePath: string, policy: ComicPolicy = POLICY, seed = 'seed') {
  const outPath = join(root, `out-${++counter}.epub`);
  const result = await buildComicEpub({ sourcePath, policy, identifierSeed: seed }, outPath);
  return { outPath, result };
}

async function entries(path: string) {
  const zip = await unzipper.Open.file(path);
  return zip.files;
}

async function entryText(path: string, name: string): Promise<string> {
  const file = (await entries(path)).find((entry) => entry.path === name);
  if (!file) throw new Error(`missing ${name}`);
  return (await file.buffer()).toString('utf-8');
}

const COMIC_INFO = `<?xml version="1.0"?><ComicInfo><Series>Fixture</Series><Number>3</Number><Manga>YesAndRightToLeft</Manga><LanguageISO>ja</LanguageISO></ComicInfo>`;

let manga: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'bookorbit-comic-builder-'));
  manga = await writeCbz([
    ['p10.png', await image(300, 450, 'png')],
    ['p2.jpg', await image(2400, 1600, 'jpeg')],
    ['p1.png', await image(2000, 3000, 'png')],
    ['ComicInfo.xml', COMIC_INFO],
  ]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('buildComicEpub', () => {
  it('writes a stored fixed-layout EPUB with one page per image, in reading order', async () => {
    const { outPath, result } = await build(manga);

    expect(result).toEqual({ pages: 3, direction: 'rtl' });
    const files = await entries(outPath);
    expect(files[0]!.path).toBe('mimetype');
    expect(files.every((file) => file.compressionMethod === 0)).toBe(true);
    expect(files.map((file) => file.path)).toEqual([
      'mimetype',
      'META-INF/container.xml',
      'OEBPS/images/page-0001.jpg',
      'OEBPS/pages/page-0001.xhtml',
      'OEBPS/images/page-0002.jpg',
      'OEBPS/pages/page-0002.xhtml',
      'OEBPS/images/page-0003.jpg',
      'OEBPS/pages/page-0003.xhtml',
      'OEBPS/nav.xhtml',
      'OEBPS/content.opf',
    ]);

    const opf = await entryText(outPath, 'OEBPS/content.opf');
    expect(opf).toContain('<meta property="rendition:layout">pre-paginated</meta>');
    expect(opf).toContain('<spine page-progression-direction="rtl">');
    expect(opf).toContain('<dc:title>Fixture 3</dc:title>');
    expect(opf).toContain('<dc:language>ja</dc:language>');
    expect(opf.indexOf('idref="page-0001"')).toBeLessThan(opf.indexOf('idref="page-0002"'));
  });

  it('fits pages inside the screen without enlarging small ones, and keeps spreads whole', async () => {
    const { outPath } = await build(manga);
    const sizes: { width?: number; height?: number; channels?: number }[] = [];
    for (const page of ['page-0001', 'page-0002', 'page-0003']) {
      const file = (await entries(outPath)).find((entry) => entry.path === `OEBPS/images/${page}.jpg`)!;
      const { width, height, channels } = await sharp(await file.buffer()).metadata();
      sizes.push({ width, height, channels });
    }
    expect(sizes).toEqual([
      { width: 965, height: 1448, channels: 1 },
      { width: 1072, height: 715, channels: 1 },
      { width: 300, height: 450, channels: 1 },
    ]);
    expect(await entryText(outPath, 'OEBPS/pages/page-0002.xhtml')).toContain('<meta name="viewport" content="width=1072, height=715"/>');
  });

  it('keeps colour for a colour screen', async () => {
    const { outPath } = await build(manga, { ...POLICY, profileId: 'libra-colour' });
    const file = (await entries(outPath)).find((entry) => entry.path === 'OEBPS/images/page-0001.jpg')!;
    expect((await sharp(await file.buffer()).metadata()).channels).toBe(3);
  });

  it('builds the same bytes from the same inputs, and a different identifier from another seed', async () => {
    const first = await build(manga, POLICY, 'same');
    const second = await build(manga, POLICY, 'same');
    const other = await build(manga, POLICY, 'other');

    expect(await readFile(second.outPath)).toEqual(await readFile(first.outPath));
    expect(await entryText(other.outPath, 'OEBPS/content.opf')).not.toEqual(await entryText(first.outPath, 'OEBPS/content.opf'));
  });

  it('lets a direction chosen for the book override ComicInfo', async () => {
    const { outPath, result } = await build(manga, { ...POLICY, bookDirection: 'ltr', defaultDirection: 'rtl' });
    expect(result.direction).toBe('ltr');
    expect(await entryText(outPath, 'OEBPS/content.opf')).toContain('<spine page-progression-direction="ltr">');
  });

  it('wraps each image in a KoboSpan only when asked', async () => {
    const plain = await build(manga);
    const spans = await build(manga, { ...POLICY, koboSpans: true });
    expect(await entryText(plain.outPath, 'OEBPS/pages/page-0001.xhtml')).not.toContain('koboSpan');
    expect(await entryText(spans.outPath, 'OEBPS/pages/page-0001.xhtml')).toContain('<span class="koboSpan" id="kobo.1.1"><img');
  });

  it('falls back to a fixed title and left to right without ComicInfo, so a renamed file builds the same bytes', async () => {
    const plain = await writeCbz([['a.png', await image(100, 150, 'png')]]);
    const { outPath, result } = await build(plain);
    expect(result.direction).toBe('ltr');
    expect(await entryText(outPath, 'OEBPS/content.opf')).toContain('<dc:title>Comic</dc:title>');

    const renamed = join(root, 'renamed.cbz');
    await writeFile(renamed, await readFile(plain));
    expect(await readFile((await build(renamed)).outPath)).toEqual(await readFile(outPath));
  });

  it('fails naming the page that cannot be read', async () => {
    const broken = await writeCbz([
      ['1.png', await image(100, 150, 'png')],
      ['2.png', Buffer.from('not an image')],
    ]);
    await expect(build(broken)).rejects.toThrow(/Page 2 \(2\.png\) failed/);
  });

  it('refuses an archive without pages', async () => {
    const empty = await writeCbz([['ComicInfo.xml', COMIC_INFO]]);
    await expect(build(empty)).rejects.toThrow('CBZ archive has no pages');
  });

  it('stops when the build is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      buildComicEpub({ sourcePath: manga, policy: POLICY, identifierSeed: 'seed', signal: controller.signal }, join(root, 'aborted.epub')),
    ).rejects.toThrow();
  });
});

describe('parseComicInfoFields', () => {
  it('reads the title, reading style and language', () => {
    expect(parseComicInfoFields(Buffer.from('<ComicInfo><Title>Witch</Title><Manga>No</Manga></ComicInfo>'))).toEqual({
      title: 'Witch',
      manga: 'No',
      language: null,
    });
  });

  it('survives a file that is not XML', () => {
    expect(parseComicInfoFields(Buffer.from('<<<'))).toEqual({ title: null, manga: null, language: null });
  });
});
