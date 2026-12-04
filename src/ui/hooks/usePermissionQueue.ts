import { useEffect, useRef, useState, type RefObject } from 'react';
import type { QueryEngine } from '../../query/QueryEngine.js';
import type { UIPermissionDecision } from '../../permissions/protocol.js';
import type { FocusLayer } from '../focus-stack.js';
import type { PermissionRequest } from '../view-protocol.js';

export function usePermissionQueue(
  engine: Pick<QueryEngine, 'setPermissionRequestHandler'>,
  mode: RefObject<'interactive' | 'auto' | 'goal'>,
) {
  const queue = useRef<PermissionRequest[]>([]);
  const [permissionRequest, setPermissionRequest] = useState<PermissionRequest | null>(null);
  const [showDiffDetail, setShowDiffDetail] = useState(false);

  useEffect(() => {
    engine.setPermissionRequestHandler((input) => {
      if (mode.current !== 'interactive') return Promise.resolve('allow');
      return new Promise<UIPermissionDecision>((resolve) => {
        const request: PermissionRequest = {
          ...input,
          onDecide(decision) {
            const index = queue.current.indexOf(request);
            if (index === -1) return;
            queue.current.splice(index, 1);
            resolve(decision);
            setShowDiffDetail(false);
            setPermissionRequest(queue.current[0] ?? null);
          },
        };
        queue.current.push(request);
        if (queue.current.length === 1) setPermissionRequest(request);
      });
    });
    return () => {
      engine.setPermissionRequestHandler(null);
      // Also resolve requests that never occupied the visible focus layer.
      for (const request of [...queue.current]) request.onDecide('deny');
    };
  }, [engine, mode]);

  const permissionLayer: FocusLayer = {
    id: 'permission',
    onKey(event) {
      if (event.ctrl && event.name.toLowerCase() === 'o') setShowDiffDetail(true);
      else if (event.name === 'return') permissionRequest?.onDecide('allow');
      else if (event.name.toLowerCase() === 'a') permissionRequest?.onDecide('allow_always');
      return true;
    },
    onEscape() {
      permissionRequest?.onDecide('deny');
      return true;
    },
    onDispose() { permissionRequest?.onDecide('deny'); },
  };
  return { permissionRequest, permissionLayer, showDiffDetail, closeDiffDetail: () => setShowDiffDetail(false) };
}
