import { lazy, Suspense } from "react";
import { Spinner } from "~/components/ui/spinner";
import type { ExcalidrawSurfaceProps } from "./ExcalidrawSurface";

const LazyExcalidrawSurface = lazy(() => import("./ExcalidrawSurface"));

export function ExcalidrawSurfaceLazy(props: ExcalidrawSurfaceProps) {
  return (
    <Suspense
      fallback={
        <div className="flex size-full min-h-[240px] flex-1 items-center justify-center text-muted-foreground">
          <Spinner size="lg" />
        </div>
      }
    >
      <LazyExcalidrawSurface {...props} />
    </Suspense>
  );
}
