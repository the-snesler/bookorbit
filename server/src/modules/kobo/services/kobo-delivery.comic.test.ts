import { createHash } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMIC_DELIVERY_FORMAT, comicPolicyKey, storeComicPolicy, type ComicPolicy } from './comic/comic-policy';
import { KoboDeliveryService, type KoboDeliveryRecord } from './kobo-delivery.service';

const POLICY: ComicPolicy = { profileId: 'libra-colour', bookDirection: 'rtl', defaultDirection: null };
const COPY = 'fixed-layout copy bytes';
const COPY_SHA = createHash('sha256').update(COPY).digest('hex');

let root: string;
let copyPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bookorbit-comic-delivery-'));
  copyPath = join(root, 'copy.epub');
  await writeFile(copyPath, COPY);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const VARIANT = { requestedVariant: null, actualVariant: 'original', outcome: 'original' } as const;

function comicRecord(overrides: Partial<KoboDeliveryRecord> = {}): KoboDeliveryRecord {
  const copy = {
    ...VARIANT,
    artifactId: COPY_SHA,
    sha256: COPY_SHA,
    sourceRevision: 'src-rev',
    format: COMIC_DELIVERY_FORMAT,
    sizeBytes: COPY.length,
    fileHash: 'h',
  };
  return {
    id: 'current',
    userId: 1,
    deviceId: 2,
    bookId: 3,
    sourceFileId: 4,
    metadata: copy,
    options: { hyphenate: false, converterVersion: null, comic: storeComicPolicy(POLICY) },
    state: 'transfer_observed',
    previousId: null,
    current: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeService({ current = null as KoboDeliveryRecord | null, ready = true, policy = POLICY } = {}) {
  const repository = {
    assertDevice: vi.fn(),
    findCurrent: vi.fn().mockResolvedValue(current),
    findById: vi.fn().mockResolvedValue(null),
    retire: vi.fn(),
    offer: vi.fn().mockImplementation((values: Partial<KoboDeliveryRecord>) => Promise.resolve({ ...values, id: 'fresh', current: true })),
  };
  const downloads = {
    findBook: vi.fn().mockResolvedValue({ id: 3, primaryFileId: 4 }),
    findPrimaryFile: vi.fn().mockResolvedValue({ id: 4, absolutePath: '/library/book.cbz', format: 'cbz', mediaOverlayAvailable: false }),
  };
  const settings = { getSettings: vi.fn().mockResolvedValue({ readAloudDelivery: null, convertToKepub: true, kepubConversionLimitMb: 100 }) };
  const artifactRelease = vi.fn();
  const source = { ...VARIANT, artifactId: 'src-rev', sourceRevision: 'src-rev', sha256: 'src-rev', format: 'cbz', sizeBytes: 999, fileHash: 'src' };
  const artifacts = {
    prepare: vi.fn().mockImplementation(() => Promise.resolve({ ...source, path: '/library/book.cbz', release: artifactRelease })),
  };
  const leaseRelease = vi.fn();
  const comics = { acquireOrQueue: vi.fn().mockResolvedValue(ready ? { path: copyPath, release: leaseRelease } : null) };
  const comicPolicy = { forBook: vi.fn().mockResolvedValue(policy) };
  const access = { assertBookAccessible: vi.fn() };
  const deps = [repository, downloads, access, settings, artifacts, {}, {}, comicPolicy, comics] as const;
  const service = new KoboDeliveryService(...(deps as unknown as ConstructorParameters<typeof KoboDeliveryService>));
  return { service, repository, artifactRelease, comics, comicPolicy, leaseRelease };
}

describe('KoboDeliveryService comics', () => {
  it('defers the offer while the copy converts, leaving the device its current copy', async () => {
    const { service, repository, comics, artifactRelease } = makeService({
      current: comicRecord(),
      policy: { ...POLICY, bookDirection: 'ltr' },
      ready: false,
    });

    await expect(service.offer(1, 2, 3)).rejects.toMatchObject({ response: { code: 'DELIVERY_PREPARING' } });

    expect(comics.acquireOrQueue).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: '/library/book.cbz', sourceRevision: 'src-rev' }));
    expect(repository.retire).not.toHaveBeenCalled();
    expect(repository.offer).not.toHaveBeenCalled();
    expect(artifactRelease).toHaveBeenCalled();
  });

  it('offers the converted copy under its own format and identity', async () => {
    const { service, repository, leaseRelease } = makeService();

    await service.offer(1, 2, 3);

    expect(repository.offer).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'offered',
        metadata: expect.objectContaining({ format: COMIC_DELIVERY_FORMAT, sha256: COPY_SHA, sizeBytes: COPY.length, sourceRevision: 'src-rev' }),
        options: expect.objectContaining({ hyphenate: false, comic: storeComicPolicy(POLICY) }),
      }),
      false,
    );
    expect(leaseRelease).toHaveBeenCalled();
  });

  it('keeps an unchanged delivery, and replaces a changed one with a plain offer once its copy is ready', async () => {
    const current = comicRecord();
    await expect(makeService({ current }).service.offer(1, 2, 3)).resolves.toBe(current);

    const changed = { ...POLICY, bookDirection: 'ltr' } as const;
    const { service, repository } = makeService({ current, policy: changed });
    await service.offer(1, 2, 3);

    // Not a replacement: the page positions Nickel reports hold in every copy of a comic.
    expect(repository.retire).toHaveBeenCalledWith(1, 2, 'current');
    expect(repository.offer).toHaveBeenCalledWith(expect.objectContaining({ state: 'offered' }), false);
    expect(repository.offer.mock.calls[0]![0].options.comic.policyKey).toBe(comicPolicyKey(changed));
  });

  it('keeps serving the current copy for a download while a changed policy converts', async () => {
    const current = comicRecord();
    const { service } = makeService({ current, policy: { ...POLICY, bookDirection: 'ltr' }, ready: false });
    const resolve = vi.spyOn(service, 'resolve').mockResolvedValue({ path: copyPath, release: vi.fn() } as never);

    await expect(service.prepareDownload(1, 2, 3, 'current')).resolves.toMatchObject({ record: current });
    expect(resolve).toHaveBeenCalledWith(1, 2, current);
  });

  it('serves the copy built with the policy the offer recorded', async () => {
    const { service, comics, comicPolicy } = makeService({ policy: { ...POLICY, bookDirection: 'ltr' } });

    const artifact = await service.resolve(1, 2, comicRecord());

    expect(comics.acquireOrQueue).toHaveBeenCalledWith(expect.objectContaining({ policy: POLICY }));
    expect(comicPolicy.forBook).not.toHaveBeenCalled();
    expect(artifact).toMatchObject({ path: copyPath, format: COMIC_DELIVERY_FORMAT, sha256: COPY_SHA });
  });

  it('treats a rebuilt copy with other bytes as stale', async () => {
    const { service } = makeService();
    const record = comicRecord({ metadata: { ...comicRecord().metadata, sha256: 'older-bytes' } });

    await expect(service.resolve(1, 2, record)).rejects.toMatchObject({ response: { code: 'DELIVERY_ARTIFACT_UNAVAILABLE' } });
  });
});
