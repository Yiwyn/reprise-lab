import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";

/**
 * URL-backed state helper: only status, filters and authorized ids belong in the URL —
 * never memory/experience content or sensitive query text.
 */
export function useUrlParams() {
  const [searchParams, setSearchParams] = useSearchParams();
  const setParams = useCallback(
    (patch: Record<string, string | null>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null || value === "") next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  return { searchParams, setParams };
}
