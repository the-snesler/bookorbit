export interface KoboComicProfile {
  width: number;
  height: number;
  color: boolean;
}

/** Screen sizes of current Kobo models. Pages are scaled to fit inside them, never enlarged. */
export const KOBO_COMIC_PROFILES = {
  clara: { width: 1072, height: 1448, color: false },
  'clara-colour': { width: 1072, height: 1448, color: true },
  libra: { width: 1264, height: 1680, color: false },
  'libra-colour': { width: 1264, height: 1680, color: true },
  'sage-forma': { width: 1440, height: 1920, color: false },
  elipsa: { width: 1404, height: 1872, color: false },
  nia: { width: 758, height: 1024, color: false },
} as const satisfies Record<string, KoboComicProfile>;

export type KoboComicProfileId = keyof typeof KOBO_COMIC_PROFILES;

export const KOBO_COMIC_PROFILE_IDS = Object.keys(KOBO_COMIC_PROFILES) as KoboComicProfileId[];

export function isKoboComicProfileId(value: string): value is KoboComicProfileId {
  return Object.hasOwn(KOBO_COMIC_PROFILES, value);
}
