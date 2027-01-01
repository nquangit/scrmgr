const SVG = 'http://www.w3.org/2000/svg';

/** Draws one of the symbols in `index.html`. It is hidden from screen readers unless it has a `label`. */
export function icon(name: string, label = '') {
  const svg = document.createElementNS(SVG, 'svg');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  return svg;
}
