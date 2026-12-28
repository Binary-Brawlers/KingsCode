import { useEffect, useState } from "react";

/**
 * Whether a scene may fetch its pictures. It may as soon as it comes close, and
 * otherwise shortly after the page itself has loaded: all scenes together are
 * lighter than one photo, and a page left open keeps its pictures even if the
 * connection drops later on.
 */
export function useNear() {
  const [near, setNear] = useState(false);
  useEffect(() => {
    // Visitors who ask to save data only fetch what they scroll to.
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    if (near || connection?.saveData) return;
    let timer: number;
    const wait = () => { timer = window.setTimeout(() => setNear(true), 1500); };
    if (document.readyState === "complete") wait();
    else window.addEventListener("load", wait, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("load", wait);
    };
  }, [near]);
  return [near, setNear] as const;
}
