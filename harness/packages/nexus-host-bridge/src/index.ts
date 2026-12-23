/**
 * `@nexus/host-bridge`：對話行程連宿主的客戶端，與一對裡組合行程跟葉子之間那條橋的編解碼
 * 和葉子這一端的連線。
 *
 * @module
 */

export { HostClient } from './client.js';
export { HOST_ABSENCE_CODES, HostCallError } from './errors.js';
export {
  PairCallError,
  PairClient,
  PairConnectError,
  PairPeerGoneError,
  PairSendError,
  type PairCallOptions,
  type PairConnectOptions,
  type PairDisconnect,
} from './pair-client.js';
export {
  PAIR_ATTACH_METHOD,
  PAIR_MAX_FRAME,
  PAIR_PROTOCOL_VERSION,
  PairFrameReader,
  PairProtocolError,
  decodePairMessage,
  encodePairMessage,
  type PairMessage,
} from './pair-protocol.js';
export { FrameReader, HOST_ERROR_CODES, PROTOCOL_VERSION, frame, type Json } from './protocol.js';
export {
  ABSENT_HOST_BRIDGE,
  HOST_BRIDGE_SERVICE,
  createHostBridge,
  type HostBridge,
  type HostBridgeHandle,
} from './service.js';
