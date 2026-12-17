import { useEffect, useState } from 'react';

const PREFIX = 'call-planner-view:';

/**
 * useState that's remembered in this browser, so a view (a tab, a month, a
 * filter) is the same when you come back to it, after switching tabs or
 * pages or reloading. `isValid` rejects a remembered value that no longer
 * fits (e.g. a month outside the schedule); the default is used instead.
 */
export function usePersisted<T>(key: string, initial: T | (() => T), isValid: (v: unknown) => boolean = () => true) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      if (raw !== null) {
        const v = JSON.parse(raw) as unknown;
        if (isValid(v)) return v as T;
      }
    } catch {
      /* not available: use the default */
    }
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  useEffect(() => {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {
      /* not remembered */
    }
  }, [key, value]);
  return [value, setValue] as const;
}
