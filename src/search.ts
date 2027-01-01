/** Lower case, without Vietnamese marks and hyphens, so that `vi` finds `Ví` and `wifi` finds `Wi-Fi`. */
export const fold = (text: string) => text.normalize('NFD').replace(/[\p{M}-]/gu, '').toLowerCase().replaceAll('đ', 'd');

/**
 * Entries with every word of `query` in `text` and at least one in `name`, best first: a name that starts with a word,
 * then one with a part that does. Both fields must be folded.
 */
export function search<T extends { name: string; text: string }>(query: string, entries: T[]) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const rank = ({ name }: T) => Math.min(...words.map((word) => name.startsWith(word) ? 0
    : name.split(/[\s.]+/).some((part) => part.startsWith(word)) ? 1 : name.includes(word) ? 2 : 3));
  return entries.filter(({ text }) => words.every((word) => text.includes(word)))
    .map((entry) => ({ entry, rank: rank(entry) }))
    .filter(({ rank }) => rank !== 3)
    .sort((a, b) => a.rank - b.rank)
    .map(({ entry }) => entry);
}
