/** Whether an element between the pointer and the page scrolls by itself. */
function scrollsItself(target: EventTarget | null) {
  for (
    let el = target instanceof Element ? target : null;
    el && el !== document.body;
    el = el.parentElement
  ) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return true;
  }
  return false;
}

/** A wheel's click moves the page in one leap; touchpads already glide. */
const isNotch = (event: WheelEvent) => event.deltaMode !== 0 || Math.abs(event.deltaY) >= 60;

/**
 * Lets a mouse wheel coast instead of leaping: the page eases to where the
 * wheel sent it. Distance is unchanged, and touch, touchpads, the keyboard,
 * the scrollbar and links keep the browser's own scrolling.
 */
export function smoothWheel() {
  let frame = 0;
  let previous = 0;
  let position = 0;
  let target = 0;

  function step(time: number) {
    // Anything else that scrolls the page takes over at once.
    if (Math.abs(window.scrollY - Math.round(position)) > 3) return stop();
    const elapsed = Math.min(40, time - previous || 16);
    previous = time;
    position += (target - position) * (1 - Math.exp(-elapsed / 120));
    if (Math.abs(target - position) < 0.5) position = target;
    window.scrollTo({ top: position, behavior: "instant" });
    if (position === target) stop();
    else frame = requestAnimationFrame(step);
  }
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function wheel(event: WheelEvent) {
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey || !event.deltaY) return;
    if (!frame && !isNotch(event)) return;
    if (scrollsItself(event.target)) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? window.innerHeight * 0.9 : 1;
    if (!frame) {
      position = target = window.scrollY;
      previous = 0;
      frame = requestAnimationFrame((time) => {
        previous = time - 16;
        step(time);
      });
    }
    const end = document.documentElement.scrollHeight - window.innerHeight;
    target = Math.max(0, Math.min(end, target + event.deltaY * unit));
  }
  window.addEventListener("wheel", wheel, { passive: false });
  return () => {
    stop();
    window.removeEventListener("wheel", wheel);
  };
}
