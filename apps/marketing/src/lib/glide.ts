/**
 * Follows a tall track whose sticky child stays on screen. Calls `paint` with
 * the progress through it (0 to 1), a touch behind the scroll so it eases in
 * and out, and with how far the stage still is from the top of the screen in
 * screen heights, and whether it has scrolled on past. Sizes are read only when the layout changes, never while
 * scrolling. A scene out of sight costs nothing.
 */
export function glide(
  track: HTMLElement,
  stage: HTMLElement,
  paint: (progress: number, distance: number, past: boolean) => void,
) {
  let frame = 0;
  let previous = 0;
  let soft = -1;
  let top = 0;
  let range = 1;
  let height = 0;
  let view = 1;
  // Where the page was when a scene out of sight was last painted.
  let unseen: number | undefined;

  function measure() {
    const box = track.getBoundingClientRect();
    top = box.top + window.scrollY;
    height = box.height;
    range = Math.max(1, box.height - stage.offsetHeight);
    view = window.innerHeight;
    unseen = undefined;
    schedule();
  }
  function read(time: number) {
    frame = 0;
    const offset = window.scrollY - top;
    const seen = offset > -view && offset < height;
    const target = Math.max(0, Math.min(1, offset / range));
    const elapsed = Math.min(50, time - previous);
    previous = time;
    if (soft < 0 || !seen) soft = target;
    else soft += (target - soft) * (1 - Math.exp(-elapsed / 80));
    if (Math.abs(target - soft) < 0.0001) soft = target;
    // Eight scenes share this page. One that is out of sight is painted once as
    // it leaves, and after that only told now and then how far away it is.
    if (seen) unseen = undefined;
    else if (unseen !== undefined && Math.abs(offset - unseen) < view * 0.2) return;
    else unseen = offset;
    paint(soft, -offset / view, offset > range + view * 0.1);
    if (soft !== target) schedule();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(read);
  }
  const observer = new ResizeObserver(measure);
  for (const element of [track, stage, document.body]) observer.observe(element);
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", measure);
  measure();
  return {
    refresh() {
      unseen = undefined;
      schedule();
    },
    stop() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
    },
  };
}
