import { useState, type ComponentProps } from "react";

import { useMediaElementSrc } from "./connectMedia";

/** An `<img>` for a machine's asset URL, which can belong to a KingsCode Connect machine. */
export function AssetImage({ src, alt, ...props }: ComponentProps<"img">) {
  const loaded = useMediaElementSrc(src);
  // Like the browser, keep the previous image on screen while a re-signed URL's bytes arrive.
  const [shown, setShown] = useState(loaded);
  if (loaded !== undefined && loaded !== shown) setShown(loaded);
  return <img {...props} alt={alt} src={loaded ?? (src ? shown : undefined)} />;
}

/** A `<video>` for a machine's asset URL, which can belong to a KingsCode Connect machine. */
export function AssetVideo({ src, ...props }: ComponentProps<"video">) {
  return <video {...props} src={useMediaElementSrc(src)} />;
}
