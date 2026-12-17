import { createHash } from 'crypto';
import { XMLParser } from 'fast-xml-parser';

import { createCbzZipEntryReadStream, isSupportedCbzZipCompression, readCbzZipIndex, type CbzZipEntry } from '../../../../common/cbz-zip-reader';
import { listCbzPages } from '../../../../common/comic-pages';
import { writeComicEpub, type ComicEpubPage } from './comic-epub-writer';
import { renderComicPage } from './comic-page-render';
import { comicPageName, resolveComicDirection, type ComicDirection, type ComicPolicy } from './comic-policy';
import { KOBO_COMIC_PROFILES, type KoboComicProfile } from './comic-profiles';

const MAX_PAGE_BYTES = 128 * 1024 * 1024;
const MAX_COMIC_INFO_BYTES = 1024 * 1024;
// One page at a time: libvips already spreads a page over the cores, and the build shares the server's
// small libuv thread pool and memory with everything else the server is doing.
const PAGE_CONCURRENCY = 1;

const comicInfoParser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, htmlEntities: true });

export interface ComicBuildInput {
  sourcePath: string;
  policy: ComicPolicy;
  /** Seeds the EPUB identifier. Pass something stable for these inputs, so a rebuild is byte-identical. */
  identifierSeed: string;
  signal?: AbortSignal;
  onPage?: (done: number, total: number) => void;
}

export interface ComicBuildResult {
  pages: number;
  direction: ComicDirection;
}

interface ComicInfoFields {
  title: string | null;
  manga: string | null;
  language: string | null;
}

async function readEntry(sourcePath: string, entry: CbzZipEntry, maxBytes: number): Promise<Buffer> {
  if (entry.uncompressedSize > maxBytes) throw new Error(`Archive entry is too large: ${entry.name}`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of createCbzZipEntryReadStream(sourcePath, entry)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new Error(`Archive entry is too large: ${entry.name}`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

export function parseComicInfoFields(xml: Buffer): ComicInfoFields {
  try {
    const info = (comicInfoParser.parse(xml.toString('utf-8')) as { ComicInfo?: Record<string, unknown> }).ComicInfo ?? {};
    const series = text(info.Series);
    const number = text(info.Number);
    return {
      title: text(info.Title) ?? (series ? (number ? `${series} ${number}` : series) : null),
      manga: text(info.Manga),
      language: text(info.LanguageISO),
    };
  } catch {
    return { title: null, manga: null, language: null };
  }
}

async function readComicInfo(sourcePath: string, entries: readonly CbzZipEntry[]): Promise<ComicInfoFields> {
  const entry = entries.find((candidate) => candidate.name.toLowerCase() === 'comicinfo.xml' && isSupportedCbzZipCompression(candidate));
  if (!entry) return { title: null, manga: null, language: null };
  try {
    return parseComicInfoFields(await readEntry(sourcePath, entry, MAX_COMIC_INFO_BYTES));
  } catch {
    return { title: null, manga: null, language: null };
  }
}

function epubLanguage(value: string | null): string {
  return value && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value) ? value : 'en';
}

export function identifierFromSeed(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function* renderPages(
  sourcePath: string,
  entries: readonly CbzZipEntry[],
  profile: KoboComicProfile,
  signal: AbortSignal | undefined,
  onPage: ComicBuildInput['onPage'],
): AsyncGenerator<ComicEpubPage> {
  const inFlight: Promise<ComicEpubPage>[] = [];
  let started = 0;
  let done = 0;
  const start = () => {
    const index = started++;
    const entry = entries[index];
    const page = readEntry(sourcePath, entry, MAX_PAGE_BYTES)
      .then((input) => renderComicPage(input, profile))
      .then((rendered) => ({ ...rendered, name: comicPageName(index + 1) }))
      .catch((error: unknown) => {
        throw new Error(`Page ${index + 1} (${entry.name}) failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    // Observed here so a page still rendering when the build fails does not become an unhandled rejection.
    page.catch(() => undefined);
    inFlight.push(page);
  };
  while (started < entries.length && inFlight.length < PAGE_CONCURRENCY) start();
  while (inFlight.length > 0) {
    const page = await inFlight.shift()!;
    signal?.throwIfAborted();
    if (started < entries.length) start();
    onPage?.(++done, entries.length);
    yield page;
  }
}

/** Converts a CBZ into a Kobo fixed-layout EPUB at `outPath`. The same input and policy always produce the same bytes. */
export async function buildComicEpub(input: ComicBuildInput, outPath: string): Promise<ComicBuildResult> {
  const index = await readCbzZipIndex(input.sourcePath);
  if (!index) throw new Error('CBZ archive is unreadable');
  const pages = listCbzPages(index.entries);
  if (pages.length === 0) throw new Error('CBZ archive has no pages');
  const info = await readComicInfo(input.sourcePath, index.entries);
  const direction = resolveComicDirection(input.policy, info.manga);
  const profile = KOBO_COMIC_PROFILES[input.policy.profileId];
  await writeComicEpub(
    outPath,
    {
      identifier: identifierFromSeed(input.identifierSeed),
      // Never the file name: a renamed file keeps its revision, and a rebuild must still give the same bytes.
      title: info.title ?? 'Comic',
      language: epubLanguage(info.language),
      direction,
      koboSpans: input.policy.koboSpans,
    },
    renderPages(input.sourcePath, pages, profile, input.signal, input.onPage),
  );
  return { pages: pages.length, direction };
}
