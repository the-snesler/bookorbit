import { createHash, randomUUID } from 'crypto';
import { readdir, writeFile } from 'fs/promises';
import { join } from 'path';

import { ZipArchive } from 'archiver';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import * as unzipper from 'unzipper';

import * as schema from '../src/db/schema';
import { waitForCondition } from './e2e/app-harness';
import {
  authHeader,
  closeReaderStateIsolationE2EContext,
  createLibraryWithFolder,
  createReaderStateIsolationE2EContext,
  locateBookByAbsolutePath,
  triggerAndWaitForLibraryScan,
  type LocatedBookFile,
  type ReaderStateIsolationE2EContext,
} from './e2e/reader-state-isolation/reader-state-isolation-harness';

type KoboDevice = { id: number; token: string };
type DownloadUrl = { Format: string; Size: number; Url: string };
type Entitlement = { BookEntitlement: { Id: string }; BookMetadata: { DownloadUrls: DownloadUrl[] } };

async function writeCbz(path: string): Promise<void> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve, reject) => {
    archive.on('end', resolve);
    archive.on('error', reject);
  });
  for (const [index, [width, height]] of [
    [1600, 2400],
    [1600, 2400],
    [3200, 2400],
  ].entries()) {
    const page = await sharp({ create: { width, height, channels: 3, background: { r: 30 * index, g: 90, b: 160 } } })
      .png()
      .toBuffer();
    archive.append(page, { name: `page-${index + 1}.png` });
  }
  archive.append('<ComicInfo><Series>Kobo Comic</Series><Number>1</Number><Manga>YesAndRightToLeft</Manga></ComicInfo>', { name: 'ComicInfo.xml' });
  await archive.finalize();
  await ended;
  await writeFile(path, Buffer.concat(chunks));
}

function entitlementsIn(entries: unknown[]): Entitlement[] {
  return entries.flatMap((entry) => {
    const value = entry as { NewEntitlement?: Entitlement; ChangedEntitlement?: Entitlement };
    return value.NewEntitlement ? [value.NewEntitlement] : [];
  });
}

describe('Kobo comic delivery (e2e)', { timeout: 180_000 }, () => {
  let ctx!: ReaderStateIsolationE2EContext;
  let comic!: LocatedBookFile;
  let device!: KoboDevice;
  let userId!: number;
  let entitlementId!: string;
  const previousConversion = process.env.KOBO_COMIC_CONVERSION;

  async function drain(): Promise<unknown[]> {
    const delivered: unknown[] = [];
    let syncToken: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const response = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/kobo/${device.token}/v1/library/sync`,
        headers: syncToken ? { 'x-kobo-synctoken': syncToken } : undefined,
      });
      expect(response.statusCode).toBe(200);
      delivered.push(...(response.json() as unknown[]));
      if (response.headers['x-kobo-sync'] !== 'continue') return delivered;
      syncToken = response.headers['x-kobo-synctoken'] as string;
    }
    throw new Error('Kobo sync did not finish within ten pages');
  }

  async function snapshotRow() {
    const [row] = await ctx.db
      .select({
        snapshotId: schema.koboSnapshotBooks.snapshotId,
        synced: schema.koboSnapshotBooks.synced,
        failure: schema.koboSnapshotBooks.deliveryFailureCode,
      })
      .from(schema.koboSnapshotBooks)
      .innerJoin(schema.koboLibrarySnapshots, eq(schema.koboLibrarySnapshots.id, schema.koboSnapshotBooks.snapshotId))
      .where(and(eq(schema.koboLibrarySnapshots.deviceId, device.id), eq(schema.koboSnapshotBooks.bookId, comic.bookId)));
    return row;
  }

  async function deliveries() {
    return ctx.db
      .select()
      .from(schema.koboDeviceDeliveries)
      .where(and(eq(schema.koboDeviceDeliveries.deviceId, device.id), eq(schema.koboDeviceDeliveries.bookId, comic.bookId)));
  }

  async function cachedCopies(): Promise<string[]> {
    try {
      return (await readdir(join(ctx.fixture.booksPath, '.comic-cache', String(comic.bookId)))).filter((name) => name.endsWith('.epub'));
    } catch {
      return [];
    }
  }

  /** Lets the deferred comic be offered on the next sync, as it would be a minute later. */
  async function retryNow(): Promise<void> {
    const row = await snapshotRow();
    await ctx.db
      .update(schema.koboSnapshotBooks)
      .set({ deliveryRetryAt: new Date(Date.now() - 1000) })
      .where(and(eq(schema.koboSnapshotBooks.snapshotId, row!.snapshotId), eq(schema.koboSnapshotBooks.bookId, comic.bookId)));
  }

  beforeAll(async () => {
    process.env.KOBO_COMIC_CONVERSION = 'true';
    ctx = await createReaderStateIsolationE2EContext();
    const library = await createLibraryWithFolder(ctx, { name: `kobo-comic-${randomUUID()}` });
    const path = join(library.folderPath, 'Kobo Comic 1.cbz');
    await writeCbz(path);
    await triggerAndWaitForLibraryScan(ctx, library.libraryId);
    comic = await locateBookByAbsolutePath(ctx, path);
    expect(comic.format).toBe('cbz');

    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.username, 'reader-state-e2e-admin'));
    userId = user!.id;

    const collection = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/collections',
      headers: authHeader(ctx.adminToken),
      payload: { name: `Kobo Comics ${randomUUID().slice(0, 8)}`, icon: 'book', syncToKobo: true },
    });
    expect([200, 201]).toContain(collection.statusCode);
    const added = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/collections/${(collection.json() as { id: number }).id}/books`,
      headers: authHeader(ctx.adminToken),
      payload: { bookIds: [comic.bookId] },
    });
    expect([200, 201]).toContain(added.statusCode);

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kobo/devices',
      headers: authHeader(ctx.adminToken),
      payload: { name: 'Kobo comic reader' },
    });
    expect([200, 201]).toContain(created.statusCode);
    device = created.json() as KoboDevice;
  }, 180_000);

  afterAll(async () => {
    if (ctx) await closeReaderStateIsolationE2EContext(ctx);
    if (previousConversion === undefined) delete process.env.KOBO_COMIC_CONVERSION;
    else process.env.KOBO_COMIC_CONVERSION = previousConversion;
  });

  it('holds the comic back while it converts, then announces the converted copy as fixed layout', async () => {
    expect(entitlementsIn(await drain())).toEqual([]);
    expect(await snapshotRow()).toMatchObject({ synced: false, failure: 'DELIVERY_PREPARING' });
    expect(await deliveries()).toEqual([]);

    await waitForCondition(async () => expect(await cachedCopies()).toHaveLength(1));
    await retryNow();
    const [entitlement] = entitlementsIn(await drain());
    const [delivery] = await deliveries();

    expect(entitlement!.BookMetadata.DownloadUrls[0]).toMatchObject({ Format: 'EPUB3FL', Size: delivery!.metadata.sizeBytes });
    expect(delivery).toMatchObject({ state: 'offered', current: true, metadata: { format: 'comic_fxl' } });
    expect(delivery!.options.comic).toMatchObject({ profileId: 'libra-colour', bookDirection: null });
    expect(await snapshotRow()).toMatchObject({ synced: true });
    entitlementId = entitlement!.BookEntitlement.Id;
  });

  it('downloads the fixed-layout EPUB it announced, in the direction ComicInfo gives', async () => {
    const [delivery] = await deliveries();
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/kobo/${device.token}/v1/books/${entitlementId}/download?delivery=${delivery!.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/epub+zip');
    expect(response.headers['content-disposition']).toContain(`book-${comic.bookFileId}.epub`);
    const body = response.rawPayload;
    expect(body.length).toBe(delivery!.metadata.sizeBytes);
    expect(createHash('sha256').update(body).digest('hex')).toBe(delivery!.metadata.sha256);

    const zip = await unzipper.Open.buffer(body);
    expect(zip.files[0]!.path).toBe('mimetype');
    const opf = (await zip.files.find((file) => file.path === 'OEBPS/content.opf')!.buffer()).toString('utf-8');
    expect(opf).toContain('<spine page-progression-direction="rtl">');
    expect(zip.files.filter((file) => file.path.startsWith('OEBPS/pages/')).map((file) => file.path)).toEqual([
      'OEBPS/pages/page-0001.xhtml',
      'OEBPS/pages/page-0002.xhtml',
      'OEBPS/pages/page-0003.xhtml',
    ]);
    await waitForCondition(async () => expect((await deliveries())[0]!.state).toBe('transfer_observed'));
  });

  it('keeps the reading progress the Kobo reports for the comic', async () => {
    const response = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/kobo/${device.token}/v1/library/${entitlementId}/state`,
      payload: {
        ReadingStates: [
          {
            EntitlementId: entitlementId,
            LastModified: new Date().toISOString(),
            CurrentBookmark: {
              LastModified: new Date().toISOString(),
              ProgressPercent: 66,
              Location: { Source: 'OEBPS/pages/page-0002.xhtml', Type: 'KoboSpan', Value: 'kobo.1.1' },
            },
            StatusInfo: { LastModified: new Date().toISOString(), Status: 'Reading' },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);

    const [progress] = await ctx.db
      .select({
        percentage: schema.readingProgress.percentage,
        pageNumber: schema.readingProgress.pageNumber,
        source: schema.readingProgress.koboLocationSource,
      })
      .from(schema.readingProgress)
      .where(and(eq(schema.readingProgress.userId, userId), eq(schema.readingProgress.bookFileId, comic.bookFileId)));
    expect(progress).toMatchObject({ percentage: 66, pageNumber: 2, source: 'OEBPS/pages/page-0002.xhtml' });
  });

  it('opens the Kobo on the page last read in the web reader', async () => {
    const settings = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/v1/kobo/settings',
      headers: authHeader(ctx.adminToken),
      payload: { twoWayProgressSync: true },
    });
    expect(settings.statusCode).toBe(200);
    const saved = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/books/files/${comic.bookFileId}/progress`,
      headers: authHeader(ctx.adminToken),
      payload: { pageNumber: 3, percentage: 90 },
    });
    expect(saved.statusCode).toBe(201);

    const response = await ctx.app.inject({ method: 'GET', url: `/api/v1/kobo/${device.token}/v1/library/${entitlementId}/state` });
    expect(response.statusCode).toBe(200);
    const body = response.json() as unknown;
    const state = (Array.isArray(body) ? body[0] : body) as { CurrentBookmark: Record<string, unknown> };

    expect(state.CurrentBookmark).toMatchObject({
      ProgressPercent: 90,
      Location: { Source: 'OEBPS/pages/page-0003.xhtml', Type: 'KoboSpan', Value: 'kobo.1.1' },
    });
  });

  it('converts and delivers the comic again when its direction is changed in the web reader', async () => {
    const [before] = await deliveries();
    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/reader/preferences/${comic.bookFileId}`,
      headers: authHeader(ctx.adminToken),
      payload: { set: { direction: 'ltr' } },
    });
    expect(patched.statusCode).toBe(204);

    expect(entitlementsIn(await drain())).toEqual([]);
    expect((await deliveries()).filter((row) => row.current).map((row) => row.id)).toEqual([before!.id]);

    await waitForCondition(async () => expect(await cachedCopies()).toHaveLength(2));
    await retryNow();
    const [entitlement] = entitlementsIn(await drain());
    const current = (await deliveries()).filter((row) => row.current);

    expect(entitlement!.BookEntitlement.Id).toBe(entitlementId);
    expect(current).toHaveLength(1);
    expect(current[0]!.id).not.toBe(before!.id);
    expect(current[0]!.previousId).toBeNull();
    expect(current[0]!.options.comic).toMatchObject({ bookDirection: 'ltr' });
  });
});
