import { REALTIME_SUBSCRIBE_STATES, type RealtimeChannel } from "@supabase/supabase-js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type RealtimeStoreScope = {
  storeId: string;
  filter: string;
};

export function realtimeStoreScope(storeId: string): RealtimeStoreScope | null {
  const normalized = storeId.trim();
  if (!UUID_PATTERN.test(normalized)) return null;
  return {
    storeId: normalized,
    filter: `store_id=eq.${normalized}`,
  };
}

export function subscribeRealtimeChannel(
  channel: RealtimeChannel,
  onStatus?: Parameters<RealtimeChannel["subscribe"]>[0],
) {
  try {
    channel.subscribe(onStatus);
  } catch (error) {
    // The SDK can fail synchronously before installing its status callback.
    if (!(error instanceof Error) || !error.message.startsWith("WebSocket not available:")) throw error;
    onStatus?.(REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR, error);
  }
}
