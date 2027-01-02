"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { subscribeRealtimeChannel } from "@/lib/supabase/realtime";
import {
  createOrderAlertAudio,
  playOrderAlertTone,
  readOrderAlertPreference,
  writeOrderAlertPreference,
} from "@/features/orders/order-alert-tone";

export type OrderAlertStatus = "off" | "armed" | "needs_activation" | "ready";
type MessageHandler = (message: string) => void;
type OrderAlertResult = "disabled" | "needs_activation" | "blocked" | "played";
type FallbackOrderAlertEvent = {
  id: string;
  orderId: string;
  displayNumber: number | null;
  occurredAt: string;
};

type OrderAlertContextValue = {
  status: OrderAlertStatus;
  soundEnabled: boolean;
  primaryLabel: string;
  toggle: (onMessage?: MessageHandler) => Promise<boolean>;
  test: (onMessage?: MessageHandler) => Promise<boolean>;
  notifyNewOrder: (displayNumber?: number, orderId?: string, onMessage?: MessageHandler) => Promise<OrderAlertResult>;
};

const OrderAlertContext = createContext<OrderAlertContextValue | null>(null);
const presenceBrowserKey = "pedeaqui:orders:alert-browser-id";
const presenceHeartbeatMs = 20_000;
const realtimeRefreshCoalesceMs = 200;
const realtimeDegradedRefreshMs = 30_000;
const fallbackFastPollMs = 5_000;
const fallbackHealthyPollMs = 30_000;
const fallbackRecentEventMs = 5 * 60_000;
const fallbackCursorPrefix = "pedeaqui:orders:alert-cursor:";
const alertedOrdersPrefix = "pedeaqui:orders:alerted:";
const alertedOrdersLimit = 100;

function getPresenceBrowserId() {
  try {
    const existing = window.localStorage.getItem(presenceBrowserKey);
    if (existing) return existing;
    const created = window.crypto.randomUUID();
    window.localStorage.setItem(presenceBrowserKey, created);
    return created;
  } catch {
    return window.crypto.randomUUID();
  }
}

function presencePayload(browserId: string, active: boolean, soundEnabled: boolean) {
  return JSON.stringify({ browserId, active, soundEnabled });
}

async function reportPanelPresence(browserId: string, active: boolean, soundEnabled: boolean) {
  await fetch("/api/order-alert/presence", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: presencePayload(browserId, active, soundEnabled),
  }).catch(() => undefined);
}

function fallbackCursorKey(storeId: string) {
  return `${fallbackCursorPrefix}${storeId}`;
}

function readFallbackCursor(storeId: string) {
  try {
    const raw = window.localStorage.getItem(fallbackCursorKey(storeId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { cursor?: unknown; updatedAt?: unknown };
    if (typeof parsed.cursor !== "string" || !/^\d+$/.test(parsed.cursor)) return null;
    if (typeof parsed.updatedAt !== "number" || Date.now() - parsed.updatedAt > fallbackRecentEventMs) return null;
    return parsed.cursor;
  } catch {
    return null;
  }
}

function writeFallbackCursor(storeId: string, cursor: string) {
  try {
    window.localStorage.setItem(fallbackCursorKey(storeId), JSON.stringify({ cursor, updatedAt: Date.now() }));
  } catch {
    // O fallback continua funcionando durante a sessão mesmo sem armazenamento persistente.
  }
}

function alertedOrdersKey(storeId: string) {
  return `${alertedOrdersPrefix}${storeId}`;
}

function readAlertedOrders(storeId: string) {
  try {
    const raw = window.localStorage.getItem(alertedOrdersKey(storeId));
    if (!raw) return [] as string[];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [] as string[];
    return parsed.filter((value): value is string => typeof value === "string").slice(0, alertedOrdersLimit);
  } catch {
    return [] as string[];
  }
}

function wasOrderAlerted(storeId: string, orderId: string) {
  return readAlertedOrders(storeId).includes(orderId);
}

function rememberAlertedOrder(storeId: string, orderId: string) {
  try {
    const current = readAlertedOrders(storeId).filter((value) => value !== orderId);
    window.localStorage.setItem(alertedOrdersKey(storeId), JSON.stringify([orderId, ...current].slice(0, alertedOrdersLimit)));
  } catch {
    // O Set em memória ainda evita duplicidade dentro da sessão atual.
  }
}

function showBackgroundNotification(displayNumber?: number) {
  if (typeof document === "undefined" || !document.hidden) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

  const suffix = displayNumber ? ` #${displayNumber}` : "";
  const notification = new Notification(`Novo pedido${suffix} · PedeAqui`, {
    body: "Um novo pedido acabou de chegar. Abra o painel para conferir.",
    tag: displayNumber ? `pedeaqui-order-${displayNumber}` : "pedeaqui-new-order",
  });
  notification.onclick = () => {
    window.focus();
    notification.close();
  };
}

export function OrderAlertProvider({ children, storeId }: { children: ReactNode; storeId: string | null }) {
  const pathname = usePathname();
  const router = useRouter();
  const [status, setStatus] = useState<OrderAlertStatus>("off");
  const statusRef = useRef<OrderAlertStatus>("off");
  const configuredRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const browserIdRef = useRef<string | null>(null);
  const realtimeRefreshTimerRef = useRef<number | null>(null);
  const realtimeConnectedRef = useRef(false);
  const fallbackPollInFlightRef = useRef(false);
  const alertingOrderIdsRef = useRef(new Set<string>());
  const alertedOrderIdsRef = useRef(new Set<string>());

  const scheduleRefresh = useCallback(() => {
    // The feed stays active throughout the panel, but only the order board needs a refresh.
    const isOrdersPage = pathname === "/pedidos" || pathname.startsWith("/pedidos/");
    if (!isOrdersPage || realtimeRefreshTimerRef.current !== null) return;
    realtimeRefreshTimerRef.current = window.setTimeout(() => {
      realtimeRefreshTimerRef.current = null;
      router.refresh();
    }, realtimeRefreshCoalesceMs);
  }, [pathname, router]);

  const updateStatus = useCallback((next: OrderAlertStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const syncPresence = useCallback((active = true) => {
    const browserId = browserIdRef.current;
    if (!browserId || !storeId) return;
    void reportPanelPresence(browserId, active, configuredRef.current);
  }, [storeId]);

  useEffect(() => {
    const audio = createOrderAlertAudio();
    const configured = readOrderAlertPreference();
    audioRef.current = audio;
    configuredRef.current = configured;
    const restoreTimer = window.setTimeout(() => {
      updateStatus(configured ? "armed" : "off");
    }, 0);

    return () => {
      window.clearTimeout(restoreTimer);
      audio.pause();
      audio.currentTime = 0;
      audioRef.current = null;
    };
  }, [updateStatus]);

  useEffect(() => {
    alertedOrderIdsRef.current = new Set(storeId ? readAlertedOrders(storeId) : []);
  }, [storeId]);

  useEffect(() => {
    let unlockInFlight = false;

    const unlockFromInteraction = () => {
      if (!configuredRef.current || statusRef.current === "ready" || unlockInFlight) return;

      const audio = audioRef.current ?? createOrderAlertAudio();
      const previousVolume = audio.volume;
      const previousMuted = audio.muted;
      audioRef.current = audio;
      unlockInFlight = true;

      audio.pause();
      audio.currentTime = 0;
      audio.muted = false;
      audio.volume = 0;

      void audio.play()
        .then(() => {
          audio.pause();
          audio.currentTime = 0;
          audio.volume = previousVolume;
          audio.muted = previousMuted;
          updateStatus("ready");
          syncPresence(true);
        })
        .catch(() => {
          audio.volume = previousVolume;
          audio.muted = previousMuted;
          if (configuredRef.current) updateStatus("needs_activation");
        })
        .finally(() => {
          unlockInFlight = false;
        });
    };

    window.addEventListener("pointerdown", unlockFromInteraction, true);
    window.addEventListener("keydown", unlockFromInteraction, true);

    return () => {
      window.removeEventListener("pointerdown", unlockFromInteraction, true);
      window.removeEventListener("keydown", unlockFromInteraction, true);
    };
  }, [syncPresence, updateStatus]);

  useEffect(() => {
    if (!storeId) return;
    const browserId = getPresenceBrowserId();
    browserIdRef.current = browserId;

    const heartbeat = () => {
      void reportPanelPresence(browserId, true, configuredRef.current);
    };
    const closePresence = () => {
      const body = presencePayload(browserId, false, configuredRef.current);
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/order-alert/presence", body);
      } else {
        void reportPanelPresence(browserId, false, configuredRef.current);
      }
    };

    heartbeat();
    const timer = window.setInterval(heartbeat, presenceHeartbeatMs);
    window.addEventListener("pagehide", closePresence);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", closePresence);
      void reportPanelPresence(browserId, false, configuredRef.current);
      if (browserIdRef.current === browserId) browserIdRef.current = null;
    };
  }, [storeId]);

  const reproduceAndValidate = useCallback(async () => {
    const audio = audioRef.current ?? createOrderAlertAudio();
    audioRef.current = audio;
    try {
      await playOrderAlertTone(audio);
      updateStatus("ready");
      return true;
    } catch {
      updateStatus(configuredRef.current ? "needs_activation" : "off");
      return false;
    }
  }, [updateStatus]);

  const activate = useCallback(async (onMessage?: MessageHandler) => {
    configuredRef.current = true;
    writeOrderAlertPreference(true);
    syncPresence(true);

    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => undefined);
    }

    const played = await reproduceAndValidate();
    if (played) {
      onMessage?.("Aviso sonoro ativado e testado neste aparelho.");
    } else {
      onMessage?.("O som ficou salvo, mas o navegador ainda bloqueou a reprodução. Verifique se a página está silenciada e toque em Liberar som.");
    }
    return played;
  }, [reproduceAndValidate, syncPresence]);

  const deactivate = useCallback((onMessage?: MessageHandler) => {
    configuredRef.current = false;
    writeOrderAlertPreference(false);
    syncPresence(true);
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    updateStatus("off");
    onMessage?.("Aviso sonoro desativado.");
  }, [syncPresence, updateStatus]);

  const toggle = useCallback(async (onMessage?: MessageHandler) => {
    if (statusRef.current === "ready" || statusRef.current === "armed") {
      deactivate(onMessage);
      return false;
    }
    return activate(onMessage);
  }, [activate, deactivate]);

  const test = useCallback(async (onMessage?: MessageHandler) => {
    const wasConfigured = configuredRef.current;
    const played = await reproduceAndValidate();
    if (!played) {
      onMessage?.("Não foi possível reproduzir o teste. Verifique o volume do computador e se o navegador ou esta guia estão silenciados.");
      return false;
    }

    if (wasConfigured) {
      onMessage?.("Teste de som reproduzido com sucesso. O aviso de novos pedidos está ativo.");
    } else {
      updateStatus("off");
      onMessage?.("Teste de som reproduzido com sucesso. Para receber alertas de novos pedidos, ative o som.");
    }
    return true;
  }, [reproduceAndValidate, updateStatus]);

  const notifyNewOrder = useCallback(async (displayNumber?: number, orderId?: string, onMessage?: MessageHandler): Promise<OrderAlertResult> => {
    if (orderId && storeId) {
      if (alertingOrderIdsRef.current.has(orderId)) return "played";
      if (alertedOrderIdsRef.current.has(orderId) || wasOrderAlerted(storeId, orderId)) {
        alertedOrderIdsRef.current.add(orderId);
        return "played";
      }
      alertingOrderIdsRef.current.add(orderId);
    }

    try {
      showBackgroundNotification(displayNumber);
      if (!configuredRef.current) return "disabled";

      const played = await reproduceAndValidate();
      if (!played) {
        onMessage?.("Novo pedido recebido, mas o navegador bloqueou o áudio. Toque em Liberar som para reativar.");
        return statusRef.current === "needs_activation" ? "needs_activation" : "blocked";
      }

      if (orderId && storeId) {
        alertedOrderIdsRef.current.add(orderId);
        rememberAlertedOrder(storeId, orderId);
      }
      return "played";
    } finally {
      if (orderId) alertingOrderIdsRef.current.delete(orderId);
    }
  }, [reproduceAndValidate, storeId]);

  useEffect(() => {
    if (!storeId) return;

    let active = true;
    let cursor = readFallbackCursor(storeId);
    let lastPollAt = 0;

    const pollFallback = async (force = false) => {
      if (!active || !navigator.onLine || fallbackPollInFlightRef.current) return;
      const minimumInterval = realtimeConnectedRef.current ? fallbackHealthyPollMs : fallbackFastPollMs;
      if (!force && Date.now() - lastPollAt < minimumInterval) return;

      lastPollAt = Date.now();
      fallbackPollInFlightRef.current = true;
      try {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const response = await fetch(`/api/order-alert/events${query}`, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok) return;
        const payload = await response.json() as { cursor?: unknown; orders?: unknown };
        if (!active || typeof payload.cursor !== "string" || !/^\d+$/.test(payload.cursor)) return;

        const orders = Array.isArray(payload.orders) ? payload.orders as FallbackOrderAlertEvent[] : [];
        for (const event of orders) {
          if (!active) return;
          if (!event || typeof event.orderId !== "string" || typeof event.occurredAt !== "string") continue;
          const occurredAt = Date.parse(event.occurredAt);
          if (!Number.isFinite(occurredAt) || Date.now() - occurredAt > fallbackRecentEventMs) continue;
          scheduleRefresh();
          await notifyNewOrder(event.displayNumber ?? undefined, event.orderId);
        }

        if (!active) return;
        cursor = payload.cursor;
        writeFallbackCursor(storeId, cursor);
      } catch {
        // O Realtime continua sendo o caminho principal; o fallback tenta novamente no próximo ciclo.
      } finally {
        fallbackPollInFlightRef.current = false;
      }
    };

    void pollFallback(true);
    const timer = window.setInterval(() => void pollFallback(), fallbackFastPollMs);
    const pollAfterOnline = () => void pollFallback(true);
    const pollAfterVisibility = () => {
      if (document.visibilityState === "visible") void pollFallback(true);
    };

    window.addEventListener("online", pollAfterOnline);
    document.addEventListener("visibilitychange", pollAfterVisibility);

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("online", pollAfterOnline);
      document.removeEventListener("visibilitychange", pollAfterVisibility);
      fallbackPollInFlightRef.current = false;
    };
  }, [notifyNewOrder, scheduleRefresh, storeId]);

  useEffect(() => {
    if (!storeId) return;

    const supabase = createClient();
    const isOrdersPage = pathname === "/pedidos" || pathname.startsWith("/pedidos/");
    let active = true;
    realtimeConnectedRef.current = false;

    const channel = supabase
      .channel(`global-order-refresh:${storeId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "orders", filter: `store_id=eq.${storeId}` },
        (payload) => {
          if (!active) return;
          const row = payload.new as { id?: string; order_status?: string; display_number?: number };
          if (!isOrdersPage && payload.eventType === "INSERT" && row.order_status === "pending_confirmation") {
            void notifyNewOrder(row.display_number, row.id);
          }
          scheduleRefresh();
        },
      );
    subscribeRealtimeChannel(channel, (next) => {
      if (!active) return;
      realtimeConnectedRef.current = next === "SUBSCRIBED";
      if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(next)) scheduleRefresh();
    });

    const refreshAfterReconnect = () => {
      realtimeConnectedRef.current = false;
      scheduleRefresh();
    };
    const refreshAfterVisibility = () => {
      if (document.visibilityState === "visible" && !realtimeConnectedRef.current) scheduleRefresh();
    };
    const degradedRefresh = window.setInterval(() => {
      if (!realtimeConnectedRef.current && navigator.onLine) scheduleRefresh();
    }, realtimeDegradedRefreshMs);

    window.addEventListener("online", refreshAfterReconnect);
    document.addEventListener("visibilitychange", refreshAfterVisibility);

    return () => {
      active = false;
      realtimeConnectedRef.current = false;
      window.removeEventListener("online", refreshAfterReconnect);
      document.removeEventListener("visibilitychange", refreshAfterVisibility);
      window.clearInterval(degradedRefresh);
      if (realtimeRefreshTimerRef.current !== null) {
        window.clearTimeout(realtimeRefreshTimerRef.current);
        realtimeRefreshTimerRef.current = null;
      }
      void supabase.removeChannel(channel);
    };
  }, [notifyNewOrder, pathname, scheduleRefresh, storeId]);

  const value = useMemo<OrderAlertContextValue>(() => ({
    status,
    soundEnabled: status !== "off",
    primaryLabel: status === "ready"
      ? "Som ativo ✓"
      : status === "armed"
        ? "Som preparado ✓"
        : status === "needs_activation"
          ? "Liberar som"
          : "Ativar som",
    toggle,
    test,
    notifyNewOrder,
  }), [notifyNewOrder, status, test, toggle]);

  return <OrderAlertContext.Provider value={value}>{children}</OrderAlertContext.Provider>;
}

export function useOrderAlert(onMessage?: MessageHandler) {
  const alert = useContext(OrderAlertContext);
  if (!alert) throw new Error("useOrderAlert deve ser usado dentro de OrderAlertProvider");

  return useMemo(() => ({
    status: alert.status,
    soundEnabled: alert.soundEnabled,
    primaryLabel: alert.primaryLabel,
    toggle: () => alert.toggle(onMessage),
    test: () => alert.test(onMessage),
    notifyNewOrder: (displayNumber?: number, orderId?: string) => alert.notifyNewOrder(displayNumber, orderId, onMessage),
  }), [alert, onMessage]);
}
