import { useState } from "react";

/** An automatic refresh must not erase errors from the action it follows. */
export function useDiskScan(load: () => Promise<void>) {
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshAfter = async (errors: string[]) => {
    setScanning(true);
    setError(errors.join("; ") || null);
    try {
      await load();
    } catch (e) {
      setError([...errors, String(e)].join("; "));
    } finally {
      setScanning(false);
    }
  };

  return { scanning, error, setError, scan: () => refreshAfter([]), refreshAfter };
}
