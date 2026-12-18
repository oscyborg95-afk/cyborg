"use client";

import { useEffect, useRef } from "react";
import JsBarcode from "jsbarcode";

// Code-128 barcode rendered as SVG (scannable by courier handhelds).
//
// With `dpi` set (a thermal label printer's resolution), every bar is drawn a
// whole number of printer dots wide. Stretched to an arbitrary width, a bar
// lands on 2.5 dots and prints as 2 or 3 at random, which is what makes a
// thermal barcode hard to scan. The barcode then takes the widest whole-dot
// size that fits the space its parent gives it, so it can come out a little
// narrower than that space.
export function Barcode({ value, className = "", dpi }: { value: string; className?: string; dpi?: number }) {
  const ref = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svg = ref.current;
    if (!svg || !value) return;
    try {
      JsBarcode(svg, value, {
        format: "CODE128",
        displayValue: false,
        margin: 0,
        height: 40,
        width: dpi ? 1 : 2, // at width 1 the viewBox width is the module count
      });
    } catch {
      // Invalid value — leave the SVG empty rather than crashing the sheet.
      return;
    }
    if (!dpi) {
      svg.style.removeProperty("width");
      svg.removeAttribute("preserveAspectRatio");
      return;
    }
    const box = svg.parentElement;
    const modules = svg.viewBox.baseVal.width;
    if (!box || !modules) return;
    // Bars only stretch vertically, so their widths stay exact.
    svg.setAttribute("preserveAspectRatio", "none");
    const fit = () => {
      // The computed width is in CSS px (96 per inch), unaffected by a preview zoom.
      const available = parseFloat(getComputedStyle(box).width);
      if (!available) return;
      const dotsPerModule = Math.max(1, Math.floor(((available / 96) * dpi) / modules));
      svg.style.width = `${((modules * dotsPerModule) / dpi) * 25.4}mm`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    return () => ro.disconnect();
  }, [value, dpi]);

  return <svg ref={ref} className={className} />;
}
