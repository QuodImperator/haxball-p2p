// Messages between browser and signaling server (JSON over WebSocket).

export type SignalKind = 'offer' | 'answer' | 'ice';

export type ClientToServer =
  | { type: 'create_room' }
  | { type: 'join_room'; code: string }
  | { type: 'signal'; to: string; kind: SignalKind; data: unknown }
  | { type: 'leave' };

export type ServerToClient =
  | { type: 'room_created'; code: string; peerId: string }
  | { type: 'room_joined'; code: string; peerId: string; hostId: string; peers: string[] }
  | { type: 'signal'; from: string; kind: SignalKind; data: unknown }
  | { type: 'peer_joined'; peerId: string }
  | { type: 'peer_left'; peerId: string }
  | { type: 'room_closed' }
  | { type: 'error'; reason: 'unknown_room' | 'room_full' | 'bad_message' | 'not_in_room' | 'unknown_peer' };

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ROOM_CODE_LENGTH);
}
