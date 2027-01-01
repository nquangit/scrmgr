export const GAP = 10;
export const BORDER = 1;
export const HEADER = 36;
export const CONTROLS = 40;

export function chromeWidth(side: boolean) {
  return 2 * BORDER + (side ? CONTROLS : 0);
}

type Size = [width: number, height: number];

export function fitScreenRows(ratios: number[], width: number, height: number, side: boolean, columns?: number): Size[][] {
  const roots = ratios.map((ratio) => Math.sqrt(ratio));
  const n = roots.length;
  if (!n) return [];
  const candidates = columns === undefined
    ? new Set(ratios.map((_, i) => Math.ceil(n / (i + 1))))
    : [Math.max(1, Math.floor(columns))];
  const chromeHeight = 2 * BORDER + HEADER + (side ? 0 : CONTROLS);
  let bestScale = -1;
  let bestRows: number[][] = [];
  for (const per of candidates) {
    const rows = Math.ceil(n / per);
    const imageHeight = (height - GAP * (rows - 1)) / rows - chromeHeight;
    const groups: number[][] = [];
    let scale = Infinity;
    for (let start = 0; start < n; start += per) {
      const row = roots.slice(start, start + per);
      groups.push(row);
      const available = width - GAP * (row.length - 1) - chromeWidth(side) * row.length;
      const sum = row.reduce((total, root) => total + root, 0);
      scale = Math.min(scale, available / sum, imageHeight * Math.min(...row));
    }
    scale = Math.max(0, scale);
    if (scale > bestScale) {
      bestScale = scale;
      bestRows = groups;
    }
  }
  return bestRows.map((row) => row.map((root) => [Math.floor(bestScale * root), Math.floor(bestScale / root)]));
}

export function fitScreens(ratios: number[], width: number, height: number, side: boolean, columns?: number): Size[] {
  return fitScreenRows(ratios, width, height, side, columns).flat();
}
