/** User Timing durations from sending this classroom turn. A committed mark
 * can arrive while narration is paused or the board is still off screen. */
export function trackWhiteboardFirstStroke(start = performance.now()) {
  let received = false;
  let painted = false;
  const pending = new Set<string>();
  let frame = 0;
  let deadline = 0;

  function observe(signal: AbortSignal) {
    frame = 0;
    if (signal.aborted || painted || performance.now() > deadline) return;
    const canvas = document.querySelector('.whiteboard-screen-canvas');
    if (canvas && document.visibilityState === 'visible') {
      const clip = canvas.getBoundingClientRect();
      for (const id of pending) {
        const element = canvas.querySelector<HTMLElement>(
          `[data-maic-element-id="${CSS.escape(id)}"] > :first-child`,
        );
        if (!element?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        const rect = element.getBoundingClientRect();
        if (
          Math.min(rect.right, clip.right, window.innerWidth) <=
            Math.max(rect.left, clip.left, 0) ||
          Math.min(rect.bottom, clip.bottom, window.innerHeight) <= Math.max(rect.top, clip.top, 0)
        )
          continue;
        // The animation is now visible in layout. Wait through a paint before
        // sampling, since rAF itself runs before the frame is painted.
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (
            signal.aborted ||
            document.visibilityState !== 'visible' ||
            !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
          )
            return;
          painted = true;
          pending.clear();
          performance.measure('openmaic.whiteboard.first-visible-stroke', { start });
        });
        return;
      }
    }
    frame = requestAnimationFrame(() => observe(signal));
  }
  return {
    receive() {
      if (received) return;
      received = true;
      performance.measure('openmaic.whiteboard.first-draw-event', { start });
    },
    present(id: string, signal: AbortSignal) {
      if (painted || signal.aborted || typeof requestAnimationFrame !== 'function') return;
      pending.add(id);
      deadline = performance.now() + 5000;
      if (!frame) frame = requestAnimationFrame(() => observe(signal));
    },
  };
}
