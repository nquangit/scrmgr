/** Number of grid columns. `layout` is "auto", "row" or a fixed number of columns. */
export function columnCount(screens: number, layout: string): number {
  if (layout === 'row') return Math.max(1, screens);
  if (layout !== 'auto') return Number(layout);
  // Phones are tall, so favour columns over rows.
  return Math.max(1, screens <= 4 ? screens : Math.ceil(screens / 2));
}
