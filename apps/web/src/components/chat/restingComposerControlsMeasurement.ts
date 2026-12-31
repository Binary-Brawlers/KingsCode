import type { RestingComposerControlsMeasurement } from "../composerFooterLayout";

/** Root appearance settings and the sm breakpoint can change text, spacing
 * and control sizes without changing the available inline size. */
export function observeTypographyChanges(invalidate: () => void): () => void {
  const appearance = new MutationObserver(invalidate);
  appearance.observe(document.documentElement, {
    attributeFilter: ["class", "style", "data-theme-id", "data-density"],
  });
  const desktop = window.matchMedia("(min-width: 40rem)");
  desktop.addEventListener("change", invalidate);
  document.fonts.addEventListener("loadingdone", invalidate);
  return () => {
    appearance.disconnect();
    desktop.removeEventListener("change", invalidate);
    document.fonts.removeEventListener("loadingdone", invalidate);
  };
}

function elementOuterWidth(element: HTMLElement): number {
  const width = element.getBoundingClientRect().width;
  if (width === 0) return 0;
  return width + inlineMarginWidth(getComputedStyle(element));
}

function inlineMarginWidth(style: CSSStyleDeclaration): number {
  return (
    (Number.parseFloat(style.marginInlineStart) || 0) +
    (Number.parseFloat(style.marginInlineEnd) || 0)
  );
}

function providerModelPickerWidths(picker: HTMLElement) {
  const style = getComputedStyle(picker);
  const margin = inlineMarginWidth(style);
  const minimum = (Number.parseFloat(style.minWidth) || 0) + margin;
  const renderedWidth = picker.getBoundingClientRect().width;
  if (renderedWidth === 0) return { natural: 0, minimum };
  const label = picker.querySelector<HTMLElement>('[data-chat-provider-model-picker-label="true"]');
  let hiddenLabelWidth = 0;
  if (label) {
    const labelStyle = getComputedStyle(label);
    const width = label.clientWidth;
    if (width !== 0 || labelStyle.flexGrow !== "0") {
      // Long model names never grow past the label's own max width.
      const limit = Number.parseFloat(labelStyle.maxWidth);
      const natural = Number.isFinite(limit)
        ? Math.min(label.scrollWidth, limit)
        : label.scrollWidth;
      hiddenLabelWidth = Math.max(0, natural - width);
    }
  }
  const maxWidth = Number.parseFloat(style.maxWidth);
  const naturalWidth = Math.min(
    renderedWidth + hiddenLabelWidth,
    Number.isFinite(maxWidth) ? maxWidth : Number.POSITIVE_INFINITY,
  );
  return { natural: naturalWidth + margin, minimum };
}

function controlBlockWidths(block: HTMLElement): { natural: number; iconOnly: number } {
  const compact = block.dataset.composerBlockIconOnly === "true";
  let natural = elementOuterWidth(block);
  let iconOnly = natural;
  for (const label of block.querySelectorAll<HTMLElement>("[data-composer-control-label]")) {
    const labelStyle = getComputedStyle(label);
    const inFlow = labelStyle.position !== "absolute";
    // Phone sr-only clipping survives compact styles overriding the label width.
    if (!inFlow && (!compact || labelStyle.clip !== "auto")) continue;
    const labelWidth = label.scrollWidth;
    const renderedWidth = inFlow ? label.getBoundingClientRect().width : 0;
    const gap = Number.parseFloat(getComputedStyle(label.parentElement!).columnGap) || 0;
    natural += labelWidth - renderedWidth + (inFlow ? 0 : gap);
    iconOnly -= renderedWidth + (inFlow ? gap : 0);
  }
  for (const icon of block.querySelectorAll<HTMLElement>("[data-composer-control-compact-icon]")) {
    const width = elementOuterWidth(icon);
    const gap = Number.parseFloat(getComputedStyle(icon.parentElement!).columnGap) || 0;
    natural -= compact ? width + gap : 0;
    iconOnly += compact ? 0 : width + gap;
  }
  return { natural, iconOnly: Math.min(natural, iconOnly) };
}

/** Measure independently of controls hidden by the previous render. */
export function measureRestingComposerControls(
  controls: HTMLElement,
): RestingComposerControlsMeasurement | null {
  const gap = Number.parseFloat(getComputedStyle(controls).columnGap) || 0;
  const picker = controls.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  const leadingControl =
    picker ?? controls.querySelector<HTMLElement>('[data-chat-provider-unavailable="true"]');
  if (!leadingControl) return null;
  const separator = controls.querySelector<HTMLElement>("[data-resting-controls-separator]");
  const separatorWidth = separator ? elementOuterWidth(separator) : 0;
  const overflow = controls.querySelector<HTMLElement>("[data-resting-controls-overflow]");
  const separatorAndGapWidth = separatorWidth > 0 ? separatorWidth + gap : 0;
  const blocks = Array.from(controls.querySelectorAll<HTMLElement>("[data-resting-block]"));
  const widths = blocks.map(controlBlockWidths);
  const pickerWidths = picker ? providerModelPickerWidths(picker) : null;
  const natural = pickerWidths?.natural ?? elementOuterWidth(leadingControl);
  return {
    gap,
    naturalFixedWidth: natural + separatorAndGapWidth,
    minimumFixedWidth: (pickerWidths?.minimum ?? natural) + separatorAndGapWidth,
    blockWidths: widths.map((width) => width.natural),
    iconOnlyBlockWidths: widths.map((width) => width.iconOnly),
    overflowWidth: overflow ? elementOuterWidth(overflow) : 0,
  };
}
