// The one tooltip of the page. Any element with a data-tip attribute gets it: under the
// pointer for mouse users, anchored to the focused mark for keyboard users.

const EDGE = 8;   // px kept between the tooltip and the window's edge

/** Centre x for a tooltip of `width` wanted at `x`, kept inside a viewport `viewport` px wide. */
export function clampTipX(x, width, viewport) {
  const half = width / 2 + EDGE;
  return Math.min(Math.max(x, half), viewport - half);
}

export function installTooltip(tip) {
  // The mark the tooltip is anchored to because the keyboard focused it; null while the
  // pointer owns the tooltip.
  let anchor = null;
  const anchored = () => anchor && anchor === document.activeElement && anchor.isConnected;
  const show = target => {
    tip.textContent = target.dataset.tip;
    tip.hidden = false;
  };
  const place = (x, y) => {
    tip.style.left = `${clampTipX(x, tip.offsetWidth, innerWidth)}px`;
    tip.style.top = `${y}px`;
  };
  const placeAt = target => {
    const box = target.getBoundingClientRect();
    // The tooltip sits above its anchor; near the top of the window it stays fully on screen.
    place(box.left + box.width / 2, Math.max(box.top, tip.offsetHeight + 14));
  };

  // Moving focus with the keyboard can scroll the page under a mouse that is lying still, and
  // Firefox and Safari then report the pointer as entering whatever is under it now. That is
  // not the user pointing at something: a pointer event that is not on a mark leaves a
  // keyboard tooltip alone. Pointing at a mark still takes the tooltip over.
  document.addEventListener('pointerover', e => {
    const target = e.target.closest?.('[data-tip]');
    if (target) { anchor = null; show(target); } else if (!anchored()) tip.hidden = true;
  });
  document.addEventListener('pointermove', e => {
    if (!tip.hidden && !anchored()) place(e.clientX, e.clientY);
  });
  document.addEventListener('pointerleave', () => { if (!anchored()) tip.hidden = true; });

  // Only for focus that came from the keyboard: a click focuses the mark too, and the pointer
  // handlers above already placed the tooltip there.
  document.addEventListener('focusin', e => {
    const target = e.target.closest?.('[data-tip]');
    if (!target || !e.target.matches(':focus-visible')) return;
    anchor = e.target;
    show(target);
    placeAt(target);
  });
  document.addEventListener('focusout', e => {
    if (e.target === anchor) anchor = null;
    if (e.target.closest?.('[data-tip]')) tip.hidden = true;
  });
  // The anchored mark moves when the page scrolls; the tooltip goes with it.
  const followAnchor = () => { if (!tip.hidden && anchored()) placeAt(anchor.closest('[data-tip]')); };
  document.addEventListener('scroll', followAnchor, { passive: true, capture: true });
}
