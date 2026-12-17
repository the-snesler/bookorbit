import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { koboComicsConfig } from '../../../../config/config';
import { ReaderPreferencesService } from '../../../reader-preferences/reader-preferences.service';
import type { ComicDirection, ComicPolicy } from './comic-policy';
import { isKoboComicProfileId, type KoboComicProfileId } from './comic-profiles';

/** A user's comic policy before the book's own reading direction is known. */
export type ComicUserPolicy = Omit<ComicPolicy, 'bookDirection'>;

/**
 * What a comic's Kobo copy should look like for a user. Conversion and the profile are set for the
 * whole server; the reading direction follows the web reader's settings for the book.
 */
@Injectable()
export class KoboComicPolicyService {
  private readonly profileId: KoboComicProfileId;

  constructor(
    @Inject(koboComicsConfig.KEY) private readonly config: ConfigType<typeof koboComicsConfig>,
    private readonly readerPreferences: ReaderPreferencesService,
  ) {
    this.profileId = isKoboComicProfileId(config.profile) ? config.profile : 'libra-colour';
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  async forUser(userId: number): Promise<ComicUserPolicy | null> {
    if (!this.config.enabled) return null;
    return {
      profileId: this.profileId,
      koboSpans: this.config.koboSpans,
      // A user without saved comic defaults reads left to right, as does one whose saved defaults carry the
      // built-in direction, so both give the same key: saving any other comic default must not re-convert every comic.
      defaultDirection: (await this.readerPreferences.findDefaultComicDirection(userId)) ?? 'ltr',
    };
  }

  async forBook(userId: number, bookFileId: number): Promise<ComicPolicy | null> {
    const policy = await this.forUser(userId);
    if (!policy) return null;
    const directions = await this.readerPreferences.findComicDirections(userId, [bookFileId]);
    return { ...policy, bookDirection: directions.get(bookFileId) ?? null };
  }

  bookDirections(userId: number, bookFileIds: readonly number[]): Promise<Map<number, ComicDirection>> {
    return this.readerPreferences.findComicDirections(userId, bookFileIds);
  }
}
