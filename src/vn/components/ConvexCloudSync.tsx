import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { ConvexProviderWithAuth, ConvexReactClient, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { AnkiSettings, MinedCard, VocabEntry } from '../../types';
import { fetchCloudVocabDelta } from '../../core/cloud-vocab';
import {
  getConvexUrl,
  getValidConvexJwt,
  isConvexConfigured,
  type StoredConvexAuth,
} from '../../core/convex-auth';
import { idbBulkPutVocab } from '../../core/idb-store';
import { getMinedCards, getVocabMap } from '../../core/storage';

export interface CloudConnectionStatus {
  state: 'unconfigured' | 'signed_out' | 'connecting' | 'connected';
  email?: string;
  plan?: string;
  cloudVocabTotal?: number;
  cloudCardsCount?: number;
  convexUrl?: string;
}

interface ConvexCloudSyncProps {
  auth: StoredConvexAuth | null;
  onStatusChange: (status: CloudConnectionStatus) => void;
  onVocabSynced: (vocabMap: Record<string, VocabEntry>, deltaOnly?: VocabEntry[]) => void;
  onCardsSynced?: (cards: MinedCard[]) => void;
  onAnkiSettingsSynced?: (ankiPatch: Partial<AnkiSettings>) => void;
}

const LiveCloudWatcher: React.FC<{
  auth: StoredConvexAuth;
  convexUrl: string;
  onStatusChange: (status: CloudConnectionStatus) => void;
  onVocabSynced: (vocabMap: Record<string, VocabEntry>, deltaOnly?: VocabEntry[]) => void;
  onCardsSynced?: (cards: MinedCard[]) => void;
  onAnkiSettingsSynced?: (ankiPatch: Partial<AnkiSettings>) => void;
}> = ({ auth, convexUrl, onStatusChange, onVocabSynced, onCardsSynced, onAnkiSettingsSynced }) => {
  const me = useQuery(api.account.getMe, {});
  const vocabStats = useQuery(api.vocab.getStats, {});
  const cardsCount = useQuery(api.cards.count, {});
  const cloudAnkiSettingsJson = useQuery(api.account.getAnkiSettings, {});

  const initializedRef = useRef(false);
  const watermarkRef = useRef(0);
  const lastStatsSigRef = useRef('');
  const lastCardsCountRef = useRef<number | null>(null);
  const lastAnkiJsonRef = useRef<string | null>(null);

  useEffect(() => {
    if (me) {
      onStatusChange({
        state: 'connected',
        email: me.email || auth.email,
        plan: me.effectivePlan.toUpperCase(),
        cloudVocabTotal: vocabStats?.total,
        cloudCardsCount: typeof cardsCount === 'number' ? cardsCount : undefined,
        convexUrl,
      });
    } else {
      onStatusChange({
        state: 'connecting',
        email: auth.email,
        convexUrl,
      });
    }
  }, [me, vocabStats?.total, cardsCount, auth.email, convexUrl, onStatusChange]);

  // Initial full sync + real-time incremental delta sync whenever Convex vocabStats changes
  useEffect(() => {
    if (!vocabStats) return;
    const sig = `${vocabStats.known}:${vocabStats.learning}:${vocabStats.ignored}:${vocabStats.total}`;
    if (sig === lastStatsSigRef.current && initializedRef.current) return;
    lastStatsSigRef.current = sig;

    let cancelled = false;

    const sync = async () => {
      try {
        if (!initializedRef.current || watermarkRef.current === 0) {
          const fullMap = await getVocabMap(true);
          if (cancelled) return;
          let maxUpdated = 0;
          for (const entry of Object.values(fullMap)) {
            if (entry.updatedAt > maxUpdated) maxUpdated = entry.updatedAt;
          }
          watermarkRef.current = maxUpdated;
          initializedRef.current = true;
          onVocabSynced(fullMap);
        } else {
          const delta = await fetchCloudVocabDelta(watermarkRef.current);
          if (cancelled || !delta || delta.length === 0) return;
          let maxUpdated = watermarkRef.current;
          for (const entry of delta) {
            if (entry.updatedAt > maxUpdated) maxUpdated = entry.updatedAt;
          }
          watermarkRef.current = maxUpdated;
          await idbBulkPutVocab(delta).catch(() => {});
          onVocabSynced({}, delta);
        }
      } catch {
        // Keep existing local cache when temporarily offline
      }
    };

    void sync();
    return () => {
      cancelled = true;
    };
  }, [vocabStats, onVocabSynced]);

  // Real-time mined cards sync whenever Convex cards count changes (e.g. mined in Chrome or VN)
  useEffect(() => {
    if (typeof cardsCount !== 'number' || !onCardsSynced) return;
    if (lastCardsCountRef.current === cardsCount) return;
    lastCardsCountRef.current = cardsCount;

    let cancelled = false;
    void getMinedCards(true)
      .then((cards) => {
        if (!cancelled) onCardsSynced(cards);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [cardsCount, onCardsSynced]);

  // Real-time Anki settings sync whenever Chrome extension or VN client updates AnkiConnect config
  useEffect(() => {
    if (!cloudAnkiSettingsJson || !onAnkiSettingsSynced) return;
    if (cloudAnkiSettingsJson === lastAnkiJsonRef.current) return;
    lastAnkiJsonRef.current = cloudAnkiSettingsJson;
    try {
      const parsed = JSON.parse(cloudAnkiSettingsJson) as Partial<AnkiSettings>;
      onAnkiSettingsSynced(parsed);
    } catch {
      // Ignore malformed JSON
    }
  }, [cloudAnkiSettingsJson, onAnkiSettingsSynced]);

  return null;
};

/**
 * Maintains a real-time WebSocket connection to KotoStream's shared Convex backend
 * (the exact same deployment used by the Chrome extension) whenever signed in.
 */
export const ConvexCloudSync: React.FC<ConvexCloudSyncProps> = ({
  auth,
  onStatusChange,
  onVocabSynced,
  onCardsSynced,
  onAnkiSettingsSynced,
}) => {
  const configured = isConvexConfigured();
  const convexUrl = getConvexUrl();

  const client = useMemo(() => {
    if (!configured || !convexUrl || !auth?.sessionToken) return null;
    return new ConvexReactClient(convexUrl);
  }, [configured, convexUrl, auth?.sessionToken]);

  useEffect(() => {
    return () => {
      void client?.close();
    };
  }, [client]);

  useEffect(() => {
    if (!configured || !convexUrl) {
      onStatusChange({ state: 'unconfigured' });
    } else if (!auth?.sessionToken) {
      onStatusChange({ state: 'signed_out', convexUrl });
    }
  }, [configured, convexUrl, auth?.sessionToken, onStatusChange]);

  const useAuth = useCallback(() => {
    const fetchAccessToken = useCallback(
      async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => {
        return getValidConvexJwt(forceRefreshToken);
      },
      []
    );
    return {
      isLoading: false,
      isAuthenticated: Boolean(auth?.sessionToken),
      fetchAccessToken,
    };
  }, [auth?.sessionToken]);

  if (!client || !auth?.sessionToken) {
    return null;
  }

  return (
    <ConvexProviderWithAuth client={client} useAuth={useAuth}>
      <LiveCloudWatcher
        auth={auth}
        convexUrl={convexUrl}
        onStatusChange={onStatusChange}
        onVocabSynced={onVocabSynced}
        onCardsSynced={onCardsSynced}
        onAnkiSettingsSynced={onAnkiSettingsSynced}
      />
    </ConvexProviderWithAuth>
  );
};
