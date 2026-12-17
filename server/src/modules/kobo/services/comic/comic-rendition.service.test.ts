import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComicPolicy } from './comic-policy';
import { ComicRenditionService, type ComicRenditionRequest } from './comic-rendition.service';

const build = vi.hoisted(() => vi.fn());
vi.mock('./comic-epub-builder', () => ({ buildComicEpub: build }));

const POLICY: ComicPolicy = { profileId: 'libra-colour', koboSpans: false, bookDirection: null, defaultDirection: null };

let root: string;
let sourcePath: string;

function makeService(cacheMaxBytes = 1024 * 1024) {
  return new ComicRenditionService({ appDataPath: root } as never, { cacheMaxBytes } as never);
}

function request(overrides: Partial<ComicRenditionRequest> = {}): ComicRenditionRequest {
  return { bookId: 7, sourcePath, sourceRevision: 'rev-1', policy: POLICY, ...overrides };
}

function writesCopy(body = 'converted') {
  return async (_input: unknown, outPath: string) => {
    await writeFile(outPath, body);
    return { pages: 1, direction: 'ltr' };
  };
}

/** Asks until the copy is ready, as successive syncs would. */
async function untilReady(service: ComicRenditionService, req: ComicRenditionRequest) {
  let lease: Awaited<ReturnType<ComicRenditionService['acquireOrQueue']>> = null;
  await vi.waitFor(async () => {
    lease = await service.acquireOrQueue(req);
    expect(lease).not.toBeNull();
  });
  return lease!;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bookorbit-comic-cache-'));
  sourcePath = join(root, 'source.cbz');
  await writeFile(sourcePath, 'source bytes');
  build.mockReset();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ComicRenditionService', () => {
  it('queues a missing copy, then leases it once it is built', async () => {
    build.mockImplementation(writesCopy());
    const service = makeService();

    await expect(service.acquireOrQueue(request())).resolves.toBeNull();
    const lease = await untilReady(service, request());

    expect(await readFile(lease.path, 'utf-8')).toBe('converted');
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0]![0]).toMatchObject({ sourcePath, policy: POLICY, identifierSeed: service.cacheKey(request()) });
    await lease.release();
  });

  it('does not queue a copy that is already waiting', async () => {
    let finish!: () => void;
    build.mockImplementation(async (input: unknown, outPath: string) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return writesCopy()(input, outPath);
    });
    const service = makeService();

    await service.acquireOrQueue(request());
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    await expect(service.acquireOrQueue(request())).resolves.toBeNull();
    finish();
    await (await untilReady(service, request())).release();

    expect(build).toHaveBeenCalledTimes(1);
  });

  it('builds one copy at a time', async () => {
    const finishers: (() => void)[] = [];
    build.mockImplementation(async (input: unknown, outPath: string) => {
      await new Promise<void>((resolve) => finishers.push(resolve));
      return writesCopy()(input, outPath);
    });
    const service = makeService();

    await service.acquireOrQueue(request({ bookId: 1 }));
    await service.acquireOrQueue(request({ bookId: 2 }));
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(build).toHaveBeenCalledTimes(1);

    finishers[0]!();
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    finishers[1]!();
    await (await untilReady(service, request({ bookId: 2 }))).release();
  });

  it('keys copies by source revision and policy', () => {
    const service = makeService();
    const keys = new Set([
      service.cacheKey(request()),
      service.cacheKey(request({ sourceRevision: 'rev-2' })),
      service.cacheKey(request({ policy: { ...POLICY, bookDirection: 'rtl' } })),
    ]);
    expect(keys.size).toBe(3);
  });

  it('does not retry a failed build on every sync, but builds a changed policy at once', async () => {
    build.mockRejectedValueOnce(new Error('Page 2 failed'));
    const service = makeService();

    await service.acquireOrQueue(request());
    await vi.waitFor(async () => {
      await expect(service.acquireOrQueue(request())).rejects.toMatchObject({ response: { code: 'COMIC_CONVERSION_FAILED' } });
    });

    build.mockImplementation(writesCopy());
    const changed = request({ policy: { ...POLICY, defaultDirection: 'rtl' } });
    await expect(service.acquireOrQueue(changed)).resolves.toBeNull();
    await (await untilReady(service, changed)).release();
  });

  it('does not cache a conversion of a source replaced while it was queued', async () => {
    build.mockImplementation(async (input: unknown, outPath: string) => {
      await writeFile(sourcePath, 'replaced bytes, longer than before');
      return writesCopy()(input, outPath);
    });
    const service = makeService();

    await service.acquireOrQueue(request());
    await vi.waitFor(async () => {
      await expect(service.acquireOrQueue(request())).rejects.toMatchObject({ response: { code: 'COMIC_CONVERSION_FAILED' } });
    });
    expect((await readdir(join(root, '.comic-cache', '7'))).filter((name) => name.endsWith('.epub'))).toEqual([]);
  });

  it('turns new work away once the queue is full', async () => {
    build.mockImplementation(() => new Promise(() => undefined));
    const service = makeService();

    for (let index = 0; index < 200; index++) await service.acquireOrQueue(request({ sourceRevision: `rev-${index}` }));

    await expect(service.acquireOrQueue(request({ sourceRevision: 'one-more' }))).rejects.toMatchObject({ response: { code: 'DELIVERY_BUSY' } });
    service.onModuleDestroy();
  });

  it('evicts the least recently used copy no download is reading', async () => {
    build.mockImplementation(writesCopy('0123456789'));
    const service = makeService(25);

    const first = await untilReady(service, request({ bookId: 1 }));
    await first.release();
    const second = await untilReady(service, request({ bookId: 2 }));
    await utimes(first.path, new Date(0), new Date(0));
    const third = await untilReady(service, request({ bookId: 3 }));

    await expect(readFile(first.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(second.path, 'utf-8')).toBe('0123456789');
    expect(await readFile(third.path, 'utf-8')).toBe('0123456789');
    await second.release();
    await third.release();
  });

  it('fails a build that would overflow the cache with copies still being read', async () => {
    build.mockImplementation(writesCopy('0123456789'));
    const service = makeService(15);

    const held = await untilReady(service, request({ bookId: 1 }));
    await service.acquireOrQueue(request({ bookId: 2 }));
    await vi.waitFor(async () => {
      await expect(service.acquireOrQueue(request({ bookId: 2 }))).rejects.toMatchObject({ response: { code: 'COMIC_CONVERSION_FAILED' } });
    });
    expect(await readFile(held.path, 'utf-8')).toBe('0123456789');
    await held.release();
  });
});
