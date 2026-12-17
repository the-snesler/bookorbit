import { createHash } from 'crypto';
import { lstat, mkdir, mkdtemp, opendir, realpath, rename, rm, stat, utimes } from 'fs/promises';
import { join } from 'path';

import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import sharp from 'sharp';

import { koboComicsConfig, storageConfig } from '../../../../config/config';
import { sanitizeLogValue } from '../../../../common/utils/log-sanitize.utils';
import { buildComicEpub } from './comic-epub-builder';
import { comicPolicyKey, type ComicPolicy } from './comic-policy';

const MAX_QUEUED = 200;
const BUILD_TIMEOUT_MS = 10 * 60_000;
// A book that failed is not retried on every sync; a changed file or policy gets a new key at once.
const FAILURE_BACKOFF_MS = 60 * 60_000;
const MAX_REMEMBERED_FAILURES = 1000;
const STALE_BUILD_MS = 60 * 60_000;
const MAX_CACHED_FILES = 5000;
const CACHE_FILE = /^[a-f0-9]{64}\.epub$/;

export interface ComicRenditionRequest {
  bookId: number;
  /** A library file the caller has already checked, as `DeliveryArtifactService` prepares it. */
  sourcePath: string;
  /** The SHA-256 of the source the caller checked. */
  sourceRevision: string;
  policy: ComicPolicy;
}

export interface ComicRenditionLease {
  path: string;
  release: () => Promise<void>;
}

interface QueuedRendition extends ComicRenditionRequest {
  key: string;
  path: string;
  signature: string;
}

async function sourceSignature(path: string): Promise<string> {
  const info = await stat(path);
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
}

/**
 * Kobo copies of comics, built one at a time in the background and kept in a size-bounded cache.
 * Building is slower than a Kobo waits for a sync answer, so a request never waits for one: it gets
 * the cached copy, or null once the build is queued, and asks again on a later sync.
 */
@Injectable()
export class ComicRenditionService implements OnModuleDestroy {
  private readonly logger = new Logger(ComicRenditionService.name);
  private readonly appDataPath: string;
  private readonly root: string;
  private readonly queued = new Map<string, QueuedRendition>();
  private readonly failures = new Map<string, number>();
  private readonly leases = new Map<string, number>();
  private running: { path: string; controller: AbortController } | null = null;

  constructor(
    @Inject(storageConfig.KEY) storage: ConfigType<typeof storageConfig>,
    @Inject(koboComicsConfig.KEY) private readonly config: ConfigType<typeof koboComicsConfig>,
  ) {
    this.appDataPath = storage.appDataPath;
    this.root = join(storage.appDataPath, '.comic-cache');
  }

  onModuleDestroy(): void {
    this.queued.clear();
    this.running?.controller.abort();
  }

  /** The cache file for a request. A libvips upgrade may change the image bytes, so its version is part of the key. */
  cacheKey(request: Pick<ComicRenditionRequest, 'sourceRevision' | 'policy'>): string {
    return createHash('sha256')
      .update(`${request.sourceRevision}|${comicPolicyKey(request.policy)}|vips=${sharp.versions.vips}`)
      .digest('hex');
  }

  async acquireOrQueue(request: ComicRenditionRequest): Promise<ComicRenditionLease | null> {
    const key = this.cacheKey(request);
    const path = join(this.root, String(request.bookId), `${key}.epub`);
    if (this.queued.has(path)) return null;

    const lease = this.lease(path);
    if (await this.isCached(request.bookId, path)) {
      await utimes(path, new Date(), new Date()).catch(() => undefined);
      return lease;
    }
    await lease.release();

    const failedAt = this.failures.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < FAILURE_BACKOFF_MS) throw new ConflictException({ code: 'COMIC_CONVERSION_FAILED' });
    if (this.queued.size >= MAX_QUEUED) throw new ConflictException({ code: 'DELIVERY_BUSY' });

    this.queued.set(path, { ...request, key, path, signature: await sourceSignature(request.sourcePath) });
    this.logger.debug(`[kobo.comic_conversion_queue] [end] bookId=${request.bookId} queued=${this.queued.size} - comic queued for conversion`);
    this.drain();
    return null;
  }

  private lease(path: string): ComicRenditionLease {
    this.leases.set(path, (this.leases.get(path) ?? 0) + 1);
    let released = false;
    return {
      path,
      release: () => {
        if (released) return Promise.resolve();
        released = true;
        const count = (this.leases.get(path) ?? 1) - 1;
        if (count > 0) this.leases.set(path, count);
        else this.leases.delete(path);
        return Promise.resolve();
      },
    };
  }

  private async isCached(bookId: number, path: string): Promise<boolean> {
    try {
      if (!(await this.isSafeBookDirectory(bookId))) return false;
      const info = await lstat(path);
      return info.isFile();
    } catch {
      return false;
    }
  }

  /** The cache must sit where the config says, and no part of it may be a link to elsewhere. */
  private async isSafeBookDirectory(bookId: number): Promise<boolean> {
    const directory = join(this.root, String(bookId));
    return (await realpath(this.root)) === join(await realpath(this.appDataPath), '.comic-cache') && !(await lstat(directory)).isSymbolicLink();
  }

  private drain(): void {
    if (this.running) return;
    const next = this.queued.values().next();
    if (next.done) return;
    const job = next.value;
    const controller = new AbortController();
    this.running = { path: job.path, controller };
    const timer = setTimeout(() => controller.abort(), BUILD_TIMEOUT_MS);
    void this.build(job, controller.signal).finally(() => {
      clearTimeout(timer);
      this.queued.delete(job.path);
      this.running = null;
      this.drain();
    });
  }

  private async build(job: QueuedRendition, signal: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    const { policy } = job;
    this.logger.log(
      `[kobo.comic_conversion] [start] bookId=${job.bookId} profile=${policy.profileId} koboSpans=${policy.koboSpans} bookDirection=${policy.bookDirection ?? 'auto'} defaultDirection=${policy.defaultDirection ?? 'auto'} - comic conversion started`,
    );
    const directory = join(this.root, String(job.bookId));
    let buildDirectory: string | null = null;
    try {
      await mkdir(directory, { recursive: true });
      if (!(await this.isSafeBookDirectory(job.bookId))) throw new ConflictException({ code: 'UNSAFE_DELIVERY_CACHE' });
      buildDirectory = await mkdtemp(join(directory, '.build-'));
      const outPath = join(buildDirectory, 'book.epub');
      // The request checked the source when it queued the build; a file replaced since then would
      // otherwise be cached under the old file's revision.
      if ((await sourceSignature(job.sourcePath)) !== job.signature) throw new ConflictException({ code: 'DELIVERY_SOURCE_CHANGED' });
      const result = await buildComicEpub(
        {
          sourcePath: job.sourcePath,
          policy,
          identifierSeed: job.key,
          signal,
          onPage: (done, total) => {
            if (done % 50 === 0)
              this.logger.debug(`[kobo.comic_conversion_page] [end] bookId=${job.bookId} done=${done} total=${total} - comic pages converted`);
          },
        },
        outPath,
      );
      if ((await sourceSignature(job.sourcePath)) !== job.signature) throw new ConflictException({ code: 'DELIVERY_SOURCE_CHANGED' });
      const outputBytes = (await stat(outPath)).size;
      await this.evict(job.path, outputBytes);
      await rename(outPath, job.path);
      this.failures.delete(job.key);
      this.logger.log(
        `[kobo.comic_conversion] [end] bookId=${job.bookId} durationMs=${Date.now() - startedAt} pages=${result.pages} direction=${result.direction} outputBytes=${outputBytes} - comic conversion completed`,
      );
    } catch (error) {
      this.rememberFailure(job.key);
      this.logger.warn(
        `[kobo.comic_conversion] [fail] bookId=${job.bookId} durationMs=${Date.now() - startedAt} errorClass=${error instanceof Error ? error.name : 'Error'} error="${sanitizeLogValue(error instanceof Error ? error.message : String(error))}" - comic conversion failed`,
      );
    } finally {
      if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private rememberFailure(key: string): void {
    this.failures.delete(key);
    this.failures.set(key, Date.now());
    if (this.failures.size > MAX_REMEMBERED_FAILURES) this.failures.delete(this.failures.keys().next().value!);
  }

  /** Frees room for a new copy by removing the least recently used ones no download is reading. */
  private async evict(publishingPath: string, requiredBytes: number): Promise<void> {
    let total = requiredBytes;
    let count = 1;
    const candidates: { path: string; size: number; mtime: number }[] = [];
    for await (const book of await opendir(this.root)) {
      if (!book.isDirectory() || !/^[1-9]\d*$/.test(book.name)) continue;
      const bookDirectory = join(this.root, book.name);
      for await (const entry of await opendir(bookDirectory)) {
        const path = join(bookDirectory, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('.build-')) {
          if (Date.now() - (await stat(path)).mtimeMs > STALE_BUILD_MS) await rm(path, { recursive: true, force: true });
          continue;
        }
        if (!entry.isFile() || !CACHE_FILE.test(entry.name)) continue;
        const info = await stat(path);
        total += info.size;
        count++;
        if (path !== publishingPath && !this.leases.has(path)) candidates.push({ path, size: info.size, mtime: info.mtimeMs });
      }
    }
    candidates.sort((a, b) => a.mtime - b.mtime);
    for (const candidate of candidates) {
      if (total <= this.config.cacheMaxBytes && count <= MAX_CACHED_FILES) return;
      if (this.leases.has(candidate.path)) continue;
      await rm(candidate.path, { force: true });
      total -= candidate.size;
      count--;
    }
    if (total > this.config.cacheMaxBytes || count > MAX_CACHED_FILES) throw new ConflictException({ code: 'DELIVERY_CACHE_FULL' });
  }
}
