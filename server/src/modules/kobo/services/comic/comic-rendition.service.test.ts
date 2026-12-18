import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComicPolicy } from './comic-policy';
import { ComicRenditionService, type ComicRenditionRequest } from './comic-rendition.service';

const build = vi.hoisted(() => vi.fn());
vi.mock('./comic-epub-builder', () => ({ buildComicEpub: build }));

const POLICY: ComicPolicy = { profileId: 'libra-colour', bookDirection: null, defaultDirection: null };

let root: string;
let sourcePath: string;

function makeService(cacheMaxBytes = 1024 * 1024) {
  return new ComicRenditionService({ appDataPath: root } as never, { cacheMaxBytes } as never);
}

function request(overrides: Partial<ComicRenditionRequest> = {}): ComicRenditionRequest {
  return { bookId: 7, sourcePath, sourceRevision: 'rev-1', policy: POLICY, ...overrides };
}

async function writesCopy(_input: unknown, outPath: string) {
  await writeFile(outPath, '0123456789');
  return { pages: 1, direction: 'ltr' };
}

async function untilReady(service: ComicRenditionService, req: ComicRenditionRequest) {
  let lease: Awaited<ReturnType<ComicRenditionService['acquireOrQueue']>> = null;
  await vi.waitFor(async () => {
    lease = await service.acquireOrQueue(req);
    expect(lease).not.toBeNull();
  });
  return lease!;
}

function untilFailed(service: ComicRenditionService, req: ComicRenditionRequest) {
  return vi.waitFor(() => expect(service.acquireOrQueue(req)).rejects.toMatchObject({ response: { code: 'COMIC_CONVERSION_FAILED' } }));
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
  it('queues missing copies, builds them one at a time, then leases them', async () => {
    const finishers: (() => void)[] = [];
    build.mockImplementation(async (input: unknown, outPath: string) => {
      await new Promise<void>((resolve) => finishers.push(resolve));
      return writesCopy(input, outPath);
    });
    const service = makeService();

    await expect(service.acquireOrQueue(request({ bookId: 1 }))).resolves.toBeNull();
    await service.acquireOrQueue(request({ bookId: 1 }));
    await service.acquireOrQueue(request({ bookId: 2 }));
    await vi.waitFor(() => expect(finishers).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(build).toHaveBeenCalledTimes(1);

    finishers[0]!();
    await vi.waitFor(() => expect(finishers).toHaveLength(2));
    finishers[1]!();
    const lease = await untilReady(service, request({ bookId: 2 }));
    expect(await readFile(lease.path, 'utf-8')).toBe('0123456789');
    expect(build).toHaveBeenCalledTimes(2);
    await lease.release();
  });

  it('does not retry a failed build on every sync, but builds a changed policy at once', async () => {
    build.mockRejectedValueOnce(new Error('Page 2 failed'));
    const service = makeService();

    await service.acquireOrQueue(request());
    await untilFailed(service, request());

    build.mockImplementation(writesCopy);
    const changed = request({ policy: { ...POLICY, defaultDirection: 'rtl' } });
    await (await untilReady(service, changed)).release();
  });

  it('does not cache a conversion of a source replaced during the build', async () => {
    build.mockImplementation(async (input: unknown, outPath: string) => {
      await writeFile(sourcePath, 'replaced bytes, longer than before');
      return writesCopy(input, outPath);
    });
    const service = makeService();

    await service.acquireOrQueue(request());
    await untilFailed(service, request());
    expect((await readdir(join(root, '.comic-cache', '7'))).filter((name) => name.endsWith('.epub'))).toEqual([]);
  });

  it('evicts the least recently used copy no download is reading', async () => {
    build.mockImplementation(writesCopy);
    const service = makeService(25);

    const first = await untilReady(service, request({ bookId: 1 }));
    await first.release();
    const second = await untilReady(service, request({ bookId: 2 }));
    await utimes(first.path, new Date(0), new Date(0));
    const third = await untilReady(service, request({ bookId: 3 }));

    await expect(readFile(first.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(second.path, 'utf-8')).toBe('0123456789');
    await second.release();
    await third.release();
  });
});
