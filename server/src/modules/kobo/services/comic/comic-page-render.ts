import sharp from 'sharp';

import type { KoboComicProfile } from './comic-profiles';

// A double-page scan at print resolution runs to about 35 megapixels.
const MAX_INPUT_PIXELS = 100_000_000;
const JPEG_QUALITY = 85;

export interface RenderedComicPage {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * One source page as the device shows it: upright, scaled to fit inside the screen, on white, and in
 * grayscale for a black-and-white screen. Spreads stay whole and are scaled down with the rest.
 */
export async function renderComicPage(input: Buffer, profile: KoboComicProfile): Promise<RenderedComicPage> {
  let image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize({ width: profile.width, height: profile.height, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' });
  if (!profile.color) image = image.grayscale().toColourspace('b-w');
  const { data, info } = await image.jpeg({ quality: JPEG_QUALITY }).toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
