"use client";

import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { isNetworkKey, NETWORKS, type NetworkDef, type NetworkKey } from "@/lib/networks";

type NetworkContextValue = {
  key: NetworkKey;
  net: NetworkDef;
  setNetwork: (next: NetworkKey) => void;
  isMainnet: boolean;
};

const NetworkContext = createContext<NetworkContextValue | null>(null);

const STORAGE_KEY = "stellar-facilitator:network";

/**
 * Site-wide mainnet/testnet selection.
 *
 * Resolution order is `?network=` → localStorage → the configured default. The
 * query parameter wins and is written back on every change, so any page — and
 * any docs link, where the snippets differ per network — is shareable and lands
 * the reader on the same network the author was looking at.
 */
export function NetworkProvider({
  defaultNetwork,
  children,
}: {
  defaultNetwork: NetworkKey;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();

  // Server and first client render must agree, so the stored preference is only
  // applied after mount. Without this the markup would mismatch for anyone whose
  // saved network differs from the default.
  const [stored, setStored] = useState<NetworkKey | null>(null);
  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isNetworkKey(saved)) setStored(saved);
  }, []);

  const key: NetworkKey = stored ?? defaultNetwork;

  const save = useCallback((next: NetworkKey) => {
    window.localStorage.setItem(STORAGE_KEY, next);
    setStored(next);
  }, []);

  const setNetwork = useCallback(
    (next: NetworkKey) => {
      save(next);
      const params = new URLSearchParams(window.location.search);
      params.set("network", next);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [pathname, router, save],
  );

  const value = useMemo<NetworkContextValue>(
    () => ({ key, net: NETWORKS[key], setNetwork, isMainnet: key === "mainnet" }),
    [key, setNetwork],
  );

  return (
    <NetworkContext.Provider value={value}>
      <Suspense fallback={null}>
        <NetworkFromUrl onRead={save} />
      </Suspense>
      {children}
    </NetworkContext.Provider>
  );
}

/**
 * Applies a `?network=` in the URL, and saves it so it survives links that do not
 * carry it. On its own because useSearchParams stops everything up to the nearest
 * Suspense boundary from being rendered on the server.
 */
function NetworkFromUrl({ onRead }: { onRead: (network: NetworkKey) => void }) {
  const fromUrl = useSearchParams().get("network");
  useEffect(() => {
    if (isNetworkKey(fromUrl)) onRead(fromUrl);
  }, [fromUrl, onRead]);
  return null;
}

export function useNetwork(): NetworkContextValue {
  const value = useContext(NetworkContext);
  if (!value) throw new Error("useNetwork must be used inside <NetworkProvider>");
  return value;
}
