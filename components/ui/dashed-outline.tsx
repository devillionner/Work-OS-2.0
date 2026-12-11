'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Пунктирна обвідка pill-кнопки з довшими штрихами, ніж дає `border-dashed`.
 * Кладеться всередину елемента з `position: relative`; колір — як у рамки outline-кнопки (`--line-strong`).
 * Штрихи розподіляються рівно по периметру (pathLength), тож на стику немає обрізаного штриха.
 */
export function DashedOutline({ dash = 8, gap = 6 }: { dash?: number; gap?: number }) {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const node = ref.current?.parentElement;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      const w = node.offsetWidth;
      const h = node.offsetHeight;
      setSize((current) => (current && current.w === w && current.h === h ? current : { w, h }));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  let rect = null;
  if (size && size.w > 1 && size.h > 1) {
    const width = size.w - 1;
    const height = size.h - 1;
    const radius = Math.min(width, height) / 2;
    const perimeter = 2 * (width + height - 4 * radius) + 2 * Math.PI * radius;
    const period = dash + gap;
    const count = Math.max(1, Math.round(perimeter / period));
    rect = <rect x={0.5} y={0.5} width={width} height={height} rx={radius} fill="none" stroke="currentColor" strokeWidth={1} strokeDasharray={`${dash} ${gap}`} pathLength={count * period} />;
  }

  return (
    <svg ref={ref} aria-hidden="true" focusable="false" className="pointer-events-none absolute inset-0 text-line-strong" style={{ width: '100%', height: '100%' }}>
      {rect}
    </svg>
  );
}
