import { useSyncExternalStore } from "react";
import { marketPolicySnapshot } from "./polling";

function subscribe(update: () => void) {
  window.addEventListener("market-usage-policy", update);
  return () => window.removeEventListener("market-usage-policy", update);
}

// A response can pause other panels and cancel their in-flight requests.
// React to that change even if no further poll completes.
export function useMarketPolicy() {
  return useSyncExternalStore(subscribe, marketPolicySnapshot);
}
