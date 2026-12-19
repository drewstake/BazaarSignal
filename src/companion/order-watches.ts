import { useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import type { MarkedLevel, OrderLevel, OrderWatchList } from "../../shared/companion/order-watch";
import { requestBackend } from "../backend";
import { auth } from "../data";
import { sessionToken } from "../session-token";
import { publishPrivateChange, watchPrivateChanges } from "./private-workspace-sync";

type Change =
  | (OrderLevel & { operation: "delete"; revision: number })
  | (MarkedLevel & { operation: "save"; itemId: string; email: boolean })
  | { operation: "save-many"; itemId: string; email: boolean; levels: MarkedLevel[] };

async function request(user: User, operation: Change | { operation: "list" }, signal?: AbortSignal) {
  const token = await sessionToken(user);
  const check = () => {
    if (auth?.currentUser !== user) throw new Error("Sign in again to manage your orders.");
  };
  check();
  const result = await requestBackend<OrderWatchList>(
    { action: "order-watch", ...operation },
    token,
    signal,
  );
  check();
  if (!Array.isArray(result?.watches)) throw new Error("Could not load your marked orders.");
  return result;
}

// The account ledger stays out of shared market storage and public links.
export function useOrderWatches(user: User | null, snapshot?: number) {
  const [data, setData] = useState<OrderWatchList | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const pendingRead = useRef<AbortController | null>(null);
  const retry = () => setReload((n) => n + 1);
  useEffect(() => {
    if (user) return watchPrivateChanges(user.uid, retry);
  }, [user]);
  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    pendingRead.current = controller;
    setError("");
    request(user, { operation: "list" }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [user, reload, snapshot]);

  async function change(input: Change) {
    if (!user) throw new Error("Sign in to mark orders.");
    const result = await request(user, input);
    pendingRead.current?.abort();
    setError("");
    setData(result);
    publishPrivateChange(user.uid);
  }
  return { data, error, retry, change };
}
