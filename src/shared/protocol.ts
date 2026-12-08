// Peer messages over the WebRTC
// Envelope: [t, e, s, p] = type, epoch, sender slot, payload; Encoding: MessagePack

import { decode, encode } from '@msgpack/msgpack';

export const MsgType = {
  JOIN: 1,
  JOIN_ACK: 2,
  JOIN_REJECT: 3,
  ROSTER: 5,
  PING: 9,
  PONG: 10,
  LEAVE: 14,
} as const;
export type MsgTypeCode = (typeof MsgType)[keyof typeof MsgType];

export const MSG_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(MsgType).map(([name, code]) => [code, name]),
);

// game (unordered) control (ordered).
export type ChannelName = 'game' | 'control';

export function channelFor(t: MsgTypeCode): ChannelName {
  return t === MsgType.PING || t === MsgType.PONG ? 'game' : 'control';
}

export const MAX_PLAYERS = 6;
export const NO_SLOT = 255;
export const Team = { RED: 0, BLUE: 1 } as const;
export type TeamId = 0 | 1;

export interface RosterEntry {
  slot: number;
  peerId: string;
  name: string;
  team: TeamId;
  joinSeq: number;
  pingMs?: number;
}

export interface Roster {
  version: number;
  hostSlot: number;
  players: RosterEntry[];
}

export interface PayloadMap {
  1: { name: string; peerId: string };
  2: { slot: number; team: TeamId; roster: Roster };
  3: { reason: 'room_full' };
  5: Roster;
  9: [t0: number];
  10: [t0: number];
  14: Record<string, never>;
}

export type Message = {
  [K in keyof PayloadMap]: { t: K; e: number; s: number; p: PayloadMap[K] };
}[keyof PayloadMap];

const KNOWN = new Set<number>(Object.values(MsgType));

export function encodeMessage(m: Message): Uint8Array {
  return encode([m.t, m.e, m.s, m.p]);
}

// Return null for malformed message
export function decodeMessage(data: Uint8Array): Message | null {
  let raw: unknown;
  try {
    raw = decode(data);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [t, e, s, p] = raw as unknown[];
  if (typeof t !== 'number' || !KNOWN.has(t)) return null;
  if (!Number.isInteger(e) || !Number.isInteger(s)) return null;
  if (p === null || typeof p !== 'object') return null;
  return { t, e, s, p } as Message;
}
