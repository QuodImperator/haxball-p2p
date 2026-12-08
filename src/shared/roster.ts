// host-authoritative player list,
// non-host receives through ROSTER message

import { MAX_PLAYERS, Team, type Roster, type RosterEntry, type TeamId } from './protocol.js';

export const MAX_NAME_LENGTH = 20;

export function cleanName(raw: unknown, fallback = 'Player'): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '';
  return name || fallback;
}

export function createRoster(hostPeerId: string, hostName: string): Roster {
  return {
    version: 1,
    hostSlot: 0,
    players: [{ slot: 0, peerId: hostPeerId, name: cleanName(hostName), team: Team.RED, joinSeq: 0 }],
  };
}

export type AddResult = { ok: true; roster: Roster; entry: RosterEntry } | { ok: false; reason: 'room_full' };

// Add player to the lowest free slot and the smaller team
export function addPlayer(roster: Roster, peerId: string, name: string): AddResult {
  const existing = roster.players.find((p) => p.peerId === peerId);
  if (existing) return { ok: true, roster, entry: existing };
  if (roster.players.length >= MAX_PLAYERS) return { ok: false, reason: 'room_full' };

  const used = new Set(roster.players.map((p) => p.slot));
  let slot = 0;
  while (used.has(slot)) slot++;
  const reds = roster.players.filter((p) => p.team === Team.RED).length;
  const team: TeamId = reds <= roster.players.length - reds ? Team.RED : Team.BLUE;
  const joinSeq = Math.max(...roster.players.map((p) => p.joinSeq)) + 1;
  const entry: RosterEntry = { slot, peerId, name: cleanName(name, `Player ${slot + 1}`), team, joinSeq };
  const players = [...roster.players, entry].sort((a, b) => a.slot - b.slot);
  return { ok: true, roster: { ...roster, version: roster.version + 1, players }, entry };
}

export function removePlayer(roster: Roster, peerId: string): Roster {
  if (!roster.players.some((p) => p.peerId === peerId)) return roster;
  return { ...roster, version: roster.version + 1, players: roster.players.filter((p) => p.peerId !== peerId) };
}
