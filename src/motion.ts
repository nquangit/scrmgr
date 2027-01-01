const still = matchMedia('(prefers-reduced-motion: reduce)');

/** Nothing if Windows has animations turned off, which the rule in the style sheet does not cover here. */
export function animate(element: Element, keyframes: PropertyIndexedKeyframes, duration: number, easing = 'cubic-bezier(.2, 0, 0, 1)') {
  return still.matches ? undefined : element.animate(keyframes, { duration, easing });
}

/** Marks the row whose work has just ended well. */
export function flash(row?: Element | null) {
  if (row) animate(row, { backgroundColor: ['color-mix(in srgb, var(--accent) 35%, transparent)', 'color-mix(in srgb, var(--accent) 0%, transparent)'] }, 600);
}

/** Shows on `button` that what it started is not done yet. */
export async function wait(button: HTMLElement, action: unknown) {
  button.ariaBusy = 'true';
  try {
    await action;
  } finally {
    button.removeAttribute('aria-busy');
  }
}
