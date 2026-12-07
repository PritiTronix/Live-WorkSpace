import { useState, useEffect } from 'react';

/**
 * Lightweight 1-second clock hook for live SLA countdown display.
 * Visual-only interpolation between backend API refreshes (no API polling).
 */
export const useSlaClock = (enabled = true, intervalMs = 1000) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => clearInterval(timer);
  }, [enabled, intervalMs]);

  return nowMs;
};

export default useSlaClock;
