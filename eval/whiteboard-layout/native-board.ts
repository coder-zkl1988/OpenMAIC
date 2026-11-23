import { HttpRuntimeStore } from '@openmaic/storage/runtime/http';
import type { Whiteboard } from '@openmaic/dsl';
import { createWhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { LEGACY_WHITEBOARD_SOURCE_VERSION } from '@/lib/whiteboard/runtime/types';

/** One fresh owner cookie for the chat, its visibility replies and every
 * board read. Each run also has a unique stage, including single-user servers. */
export async function openEvalBoard(baseUrl: string, stageId: string) {
  const url = new URL('/api/persistence', baseUrl).href;
  const identity = await fetch(url + '/learner-key');
  if (!identity.ok) throw new Error(`Eval owner lookup failed (HTTP ${identity.status})`);
  const { learnerKey } = await identity.json();
  if (typeof learnerKey !== 'string' || !learnerKey) throw new Error('Eval owner missing');
  const cookie = identity.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0])
    .join('; ');
  const headers: Record<string, string> = cookie ? { Cookie: cookie } : {};
  const store = new HttpRuntimeStore({ baseUrl: url, headers: () => headers });
  const service = createWhiteboardRuntimeService({ store, resolveLearnerKey: () => learnerKey });
  return {
    headers,
    async seed(whiteboard: Whiteboard) {
      const fingerprint = await sha256Canonical({
        sourceVersion: LEGACY_WHITEBOARD_SOURCE_VERSION,
        stageId,
        whiteboard,
      });
      const { state } = await service.append({
        stageId,
        expectedLastSeq: null,
        payload: {
          payloadVersion: 1,
          operationId: 'eval-seed',
          operation: {
            kind: 'legacy_snapshot_imported',
            source: { kind: 'stage.whiteboard', fingerprint },
            whiteboard,
          },
        },
      });
      return state;
    },
    async read(lastSeq: number) {
      const state = await service.read(stageId, lastSeq);
      if (state.lastSeq !== lastSeq)
        throw new Error(`Missing committed whiteboard revision ${lastSeq}`);
      return state;
    },
    async reply(queryId: string, open: boolean, signal: AbortSignal) {
      const res = await fetch(new URL('/api/chat/pi/whiteboard-visibility', baseUrl), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ stageId, queryId, visibility: open ? 'open' : 'closed' }),
      });
      if (!res.ok && res.status !== 404)
        throw new Error(`Visibility reply failed (HTTP ${res.status})`);
    },
    dispose: () => store.deleteLearnerRuntime(stageId, learnerKey),
  };
}
