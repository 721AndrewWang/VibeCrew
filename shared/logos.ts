/**
 * The logos to choose from in Settings → Appearance. Each glyph is drawn in currentColor on a 128 × 128
 * grid, so the same markup makes the app icon (white on a dark tile), the logo inside the app (the
 * theme's logo colours) and the picker. After changing one, run `npm run icons` for the PNGs.
 */
export const LOGOS = [
  {
    id: 'c',
    name: 'Letter C',
    glyph: '<path d="M85.1 44.9A27 27 0 1 0 85.1 83.1" fill="none" stroke="currentColor" stroke-width="15" stroke-linecap="round"/>',
  },
  {
    id: 'circuit',
    name: 'Circuit C',
    glyph:
      '<path d="M83 38H64A26 26 0 0 0 64 90H83" fill="none" stroke="currentColor" stroke-width="12"/>' +
      '<circle cx="90" cy="38" r="9" fill="currentColor"/><circle cx="90" cy="90" r="9" fill="currentColor"/>' +
      '<circle cx="68" cy="64" r="7" fill="currentColor"/>',
  },
  {
    id: 'signal',
    name: 'Signal C',
    glyph:
      '<path d="M84 38H64A26 26 0 0 0 64 90H84" fill="none" stroke="currentColor" stroke-width="11"/>' +
      '<circle cx="92" cy="38" r="8" fill="none" stroke="currentColor" stroke-width="5"/>' +
      '<circle cx="92" cy="90" r="8" fill="none" stroke="currentColor" stroke-width="5"/>' +
      '<path d="M64 64H80" stroke="currentColor" stroke-width="7" stroke-linecap="round"/><circle cx="88" cy="64" r="6" fill="currentColor"/>',
  },
  {
    id: 'chip',
    name: 'Angular C',
    glyph:
      '<path d="M92 46 80 34H50L34 50V78L50 94H80L92 82" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="square"/>' +
      '<rect x="58" y="57" width="22" height="14" fill="currentColor"/>',
  },
  {
    id: 'orbit',
    name: 'Orbit crew',
    glyph:
      '<circle cx="64" cy="64" r="29" fill="none" stroke="currentColor" stroke-opacity=".4" stroke-width="5"/>' +
      '<circle cx="64" cy="64" r="11" fill="currentColor"/><circle cx="64" cy="35" r="8.5" fill="currentColor"/>' +
      '<circle cx="38.9" cy="78.5" r="8.5" fill="currentColor"/><circle cx="89.1" cy="78.5" r="8.5" fill="currentColor"/>',
  },
  {
    id: 'bot',
    name: 'Robot',
    glyph:
      '<rect x="32" y="48" width="64" height="46" rx="15" fill="none" stroke="currentColor" stroke-width="8"/>' +
      '<path d="M64 48V37" stroke="currentColor" stroke-width="8" stroke-linecap="round"/><circle cx="64" cy="31" r="6.5" fill="currentColor"/>' +
      '<circle cx="52" cy="70" r="6" fill="currentColor"/><circle cx="76" cy="70" r="6" fill="currentColor"/>',
  },
  {
    id: 'prompt',
    name: 'Terminal',
    glyph:
      '<path d="M38 44 60 64 38 84" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M68 84H90" stroke="currentColor" stroke-width="12" stroke-linecap="round"/>',
  },
  {
    id: 'wave',
    name: 'Sound wave',
    glyph: '<path d="M42 48V80M64 36V92M86 54V74" fill="none" stroke="currentColor" stroke-width="14" stroke-linecap="round"/>',
  },
  {
    id: 'code',
    name: 'Code brackets',
    glyph:
      '<path d="M49 42 28 64 49 86M79 42l21 22-21 22" fill="none" stroke="currentColor" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="64" cy="64" r="9" fill="currentColor"/>',
  },
] as const;

export type LogoId = (typeof LOGOS)[number]['id'];

export const DEFAULT_LOGO: LogoId = 'circuit';

export function isLogoId(v: unknown): v is LogoId {
  return LOGOS.some((l) => l.id === v);
}

export function logoOf(id: string | undefined) {
  return LOGOS.find((l) => l.id === id) || LOGOS[0];
}

/** The app icon (Dock, window, tray, browser tab): the mark in white on a dark tile with a faint rim. */
export function appIconSvg(id: string | undefined): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">' +
    '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#303030"/><stop offset="1" stop-color="#0b0b0b"/></linearGradient></defs>' +
    '<rect width="128" height="128" rx="28" fill="url(#bg)"/>' +
    '<rect x="1" y="1" width="126" height="126" rx="27" fill="none" stroke="#fff" stroke-opacity="0.16" stroke-width="2"/>' +
    logoOf(id).glyph.replaceAll('currentColor', '#fff') +
    '</svg>\n'
  );
}
