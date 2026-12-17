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

function comicRecord(overrides: Partial<KoboDeliveryRecord> = {}): KoboDeliveryRecord {
  return {
    id: 'current',
    userId: 1,
    deviceId: 2,
    bookId: 3,
    sourceFileId: 4,
    metadata: {
      artifactId: COPY_SHA,
      sourceRevision: 'src-rev',
      requestedVariant: null,
      actualVariant: 'original',
      format: COMIC_DELIVERY_FORMAT,
      sizeBytes: COPY.length,
      sha256: COPY_SHA,
      fileHash: 'copy-hash',
      outcome: 'original',
    },
    options: { hyphenate: false, converterVersion: null, comic: storeComicPolicy(POLICY) },
    state: 'transfer_observed',
    previousId: null,
    current: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeService({
  current = null,
  ready = true,
  policy = POLICY,
}: { current?: KoboDeliveryRecord | null; ready?: boolean; policy?: ComicPolicy } = {}) {
  const repository = {
    assertDevice: vi.fn().mockResolvedValue(undefined),
    findCurrent: vi.fn().mockResolvedValue(current),
    findById: vi.fn().mockResolvedValue(null),
    retire: vi.fn().mockResolvedValue(undefined),
    offer: vi.fn().mockImplementation((values: Partial<KoboDeliveryRecord>) => Promise.resolve({ ...values, id: 'fresh', current: true })),
  };
  const downloads = {
    findBook: vi.fn().mockResolvedValue({ id: 3, primaryFileId: 4 }),
    findPrimaryFile: vi.fn().mockResolvedValue({ id: 4, absolutePath: '/library/book.cbz', format: 'cbz', mediaOverlayAvailable: false }),
  };
  const settings = {
    getSettings: vi
      .fn()
      .mockResolvedValue({ readAloudDelivery: null, convertToKepub: true, forceEnableHyphenation: true, kepubConversionLimitMb: 100 }),
  };
  const artifactRelease = vi.fn().mockResolvedValue(undefined);
  const artifacts = {
    prepare: vi.fn().mockImplementation(() =>
      Promise.resolve({
        artifactId: 'src-rev',
        sourceRevision: 'src-rev',
        requestedVariant: null,
        actualVariant: 'original',
        format: 'cbz',
        sizeBytes: 999,
        sha256: 'src-rev',
        fileHash: 'src-hash',
        outcome: 'original',
        path: '/library/book.cbz',
        release: artifactRelease,
      }),
    ),
  };
  const leaseRelease = vi.fn().mockResolvedValue(undefined);
  const comics = { acquireOrQueue: vi.fn().mockResolvedValue(ready ? { path: copyPath, release: leaseRelease } : null) };
  const comicPolicy = { forBook: vi.fn().mockResolvedValue(policy) };
  const service = new KoboDeliveryService(
    repository as never,
    downloads as never,
    { assertBookAccessible: vi.fn().mockResolvedValue(undefined) } as never,
    settings as never,
    artifacts as never,
    {} as never,
    {} as never,
    comicPolicy as never,
    comics as never,
  );
  return { service, repository, artifacts, artifactRelease, comics, comicPolicy, leaseRelease };
}

describe('KoboDeliveryService comic offers', () => {
  it('defers the offer while the copy is being converted', async () => {
    const { service, repository, comics, artifactRelease } = makeService({ ready: false });

    await expect(service.offer(1, 2, 3)).rejects.toMatchObject({ response: { code: 'DELIVERY_PREPARING' } });

    expect(comics.acquireOrQueue).toHaveBeenCalledWith({ bookId: 3, sourcePath: '/library/book.cbz', sourceRevision: 'src-rev', policy: POLICY });
    expect(repository.offer).not.toHaveBeenCalled();
    expect(artifactRelease).toHaveBeenCalled();
  });

  it('offers the converted copy under its own format and identity', async () => {
    const { service, repository, leaseRelease } = makeService();

    await service.offer(1, 2, 3);

    expect(repository.offer).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceFileId: 4,
        state: 'offered',
        metadata: expect.objectContaining({
          format: COMIC_DELIVERY_FORMAT,
          sha256: COPY_SHA,
          artifactId: COPY_SHA,
          sizeBytes: COPY.length,
          sourceRevision: 'src-rev',
        }),
        options: expect.objectContaining({ hyphenate: false, comic: storeComicPolicy(POLICY) }),
      }),
      false,
    );
    expect(leaseRelease).toHaveBeenCalled();
  });

  it('keeps a comic delivery whose policy has not changed', async () => {
    const current = comicRecord();
    const { service, repository, comics } = makeService({ current });

    await expect(service.offer(1, 2, 3)).resolves.toBe(current);

    expect(comics.acquireOrQueue).not.toHaveBeenCalled();
    expect(repository.retire).not.toHaveBeenCalled();
  });

  it('replaces a comic delivery once the copy for its changed policy is ready', async () => {
    const changed = { ...POLICY, bookDirection: 'ltr' } as const;
    const { service, repository, comics } = makeService({ current: comicRecord(), policy: changed });

    await service.offer(1, 2, 3);

    expect(comics.acquireOrQueue).toHaveBeenCalledWith(expect.objectContaining({ policy: changed }));
    // A plain first offer, not a replacement: the Kobo's page positions hold in every copy of a comic.
    expect(repository.retire).toHaveBeenCalledWith(1, 2, 'current');
    expect(repository.retire.mock.invocationCallOrder[0]).toBeLessThan(repository.offer.mock.invocationCallOrder[0]!);
    expect(repository.offer).toHaveBeenCalledWith(expect.objectContaining({ state: 'offered' }), false);
    expect(repository.offer.mock.calls[0]![0].options.comic.policyKey).toBe(comicPolicyKey(changed));
  });

  it('keeps serving the device its copy for a download while the copy for a changed policy converts', async () => {
    const current = comicRecord();
    const { service } = makeService({ current, policy: { ...POLICY, bookDirection: 'ltr' }, ready: false });
    const resolve = vi.spyOn(service, 'resolve').mockResolvedValue({ path: copyPath, release: vi.fn() } as never);

    const result = await service.prepareDownload(1, 2, 3, 'current');

    expect(result.record).toBe(current);
    expect(resolve).toHaveBeenCalledWith(1, 2, current);
  });

  it('still refuses a download of a comic that has no copy yet', async () => {
    const { service } = makeService({ ready: false });

    await expect(service.prepareDownload(1, 2, 3)).rejects.toMatchObject({ response: { code: 'DELIVERY_PREPARING' } });
  });

  it('leaves the device its copy while the copy for a changed policy is still converting', async () => {
    const { service, repository } = makeService({ current: comicRecord(), policy: { ...POLICY, bookDirection: 'ltr' }, ready: false });

    await expect(service.offer(1, 2, 3)).rejects.toMatchObject({ response: { code: 'DELIVERY_PREPARING' } });

    expect(repository.retire).not.toHaveBeenCalled();
    expect(repository.offer).not.toHaveBeenCalled();
  });
});

describe('KoboDeliveryService comic downloads', () => {
  it('serves the copy built with the policy the offer recorded', async () => {
    const { service, comics, comicPolicy } = makeService({ policy: { ...POLICY, bookDirection: 'ltr' } });

    const artifact = await service.resolve(1, 2, comicRecord());

    expect(comics.acquireOrQueue).toHaveBeenCalledWith({ bookId: 3, sourcePath: '/library/book.cbz', sourceRevision: 'src-rev', policy: POLICY });
    expect(comicPolicy.forBook).not.toHaveBeenCalled();
    expect(artifact).toMatchObject({ path: copyPath, format: COMIC_DELIVERY_FORMAT, sha256: COPY_SHA });
    await artifact.release();
  });

  it('asks the device to come back while an evicted copy is converted again', async () => {
    const { service, artifactRelease } = makeService({ ready: false });

    await expect(service.resolve(1, 2, comicRecord())).rejects.toMatchObject({ response: { code: 'DELIVERY_PREPARING' } });

    expect(artifactRelease).toHaveBeenCalled();
  });

  it('treats a rebuilt copy with other bytes as stale, so the download offers it afresh', async () => {
    const { service, leaseRelease } = makeService();

    await expect(service.resolve(1, 2, comicRecord({ metadata: { ...comicRecord().metadata, sha256: 'older-bytes' } }))).rejects.toMatchObject({
      response: { code: 'DELIVERY_ARTIFACT_UNAVAILABLE' },
    });

    expect(leaseRelease).toHaveBeenCalled();
  });

  it('refuses a comic delivery whose recorded policy this build cannot rebuild', async () => {
    const { service } = makeService();
    const record = comicRecord({
      options: { hyphenate: false, converterVersion: null, comic: { ...storeComicPolicy(POLICY), profileId: 'kindle' } },
    });

    await expect(service.resolve(1, 2, record)).rejects.toMatchObject({ response: { code: 'DELIVERY_ARTIFACT_UNAVAILABLE' } });
  });
});
