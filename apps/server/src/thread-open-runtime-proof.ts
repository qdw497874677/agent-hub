import { asSessionId, type NodeGateway } from '@agent-hub/domain';

/** Bind SQLite's exact active delivery to gateway-owned, synchronous live proof. */
export function createThreadOpenRuntimeProof(gateway:Pick<NodeGateway,'isTurnDispatchActive'>) {
  return (active:{binding:{sessionId:string};workerId:string;startAttemptId:string;dispatchAttemptId:string;deliveryId:string}):boolean => {
    try {
      return gateway.isTurnDispatchActive?.({sessionId:asSessionId(active.binding.sessionId),workerId:active.workerId,startAttemptId:active.startAttemptId,dispatchAttemptId:active.dispatchAttemptId,deliveryId:active.deliveryId})===true;
    } catch { return false; }
  };
}
