// Event kinds: what a date is for. One list for the pipeline (classification,
// data contract), the page (filter chips, badges) and the feeds (CATEGORIES).
export const KINDS = [
  { id: 'spiel', label: 'Spiele & Wettkämpfe', short: 'Spiel', emoji: '🏆' },
  { id: 'training', label: 'Training', short: 'Training', emoji: '💪' },
  { id: 'veranstaltung', label: 'Veranstaltungen', short: 'Veranstaltung', emoji: '🎉' },
];
export const KIND_IDS = KINDS.map((k) => k.id);
/** What a venue can be reserved for; a venue without `use` serves both. */
export const VENUE_USES = ['spiel', 'training'];
/**
 * Youth age classes, oldest first. One class holds two years, named by the
 * letter football and handball use and by the under-age number the other
 * sports write (rugby's U18 and football's U19 are both the A-Jugend);
 * `nachwuchs` is youth without a readable class. A date without any is for
 * adults or for everyone. `span`: what else the search finds the class by.
 */
export const AGES = [
  { id: 'u19', label: 'A-Jugend', short: 'U19', span: 'U18' },
  { id: 'u17', label: 'B-Jugend', short: 'U17', span: 'U16' },
  { id: 'u15', label: 'C-Jugend', short: 'U15', span: 'U14' },
  { id: 'u13', label: 'D-Jugend', short: 'U13', span: 'U12' },
  { id: 'u11', label: 'E-Jugend', short: 'U11', span: 'U10' },
  { id: 'u9', label: 'F-Jugend', short: 'U9', span: 'U8 Minis' },
  { id: 'u7', label: 'G-Jugend', short: 'U7', span: 'U6 Bambini' },
  { id: 'nachwuchs', label: 'Jugend ohne Klasse', short: 'Jugend', span: '' },
];
export const AGE_IDS = AGES.map((a) => a.id);
