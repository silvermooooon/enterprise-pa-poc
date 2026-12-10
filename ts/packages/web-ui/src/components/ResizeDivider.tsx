import React, { useRef, useState } from "react";

interface ResizeDividerProps {
  onDelta: (dx: number) => void;
  ariaLabel?: string;
}

/**
 * Meta Muse v15.1 cursor-tracking glowing vertical resize divider.
 */
export const ResizeDivider: React.FC<ResizeDividerProps> = ({ onDelta, ariaLabel = "调整面板宽度" }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const handleMouseMoveGlow = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    el.style.setProperty("--divider-y", `${y}px`);
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(true);
    let lastX = e.clientX;
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - lastX;
      lastX = ev.clientX;
      if (dx !== 0) onDelta(dx);
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      className={`muse-resize-divider ${dragging ? "dragging" : ""}`}
      onMouseMove={handleMouseMoveGlow}
      onMouseDown={handleMouseDown}
    />
  );
};
