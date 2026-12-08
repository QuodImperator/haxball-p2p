// Lobby logic. The host owns the player list (host-authoritative);
// everyone else opens a WebRTC link to the host and sends JOIN.

import {
  MSG_NAMES,
  MsgType,
  NO_SLOT,
  type Message,
  type PayloadMap,
  type Roster,
} from '../shared/protocol.js';
import { addPlayer, createRoster, removePlayer } from '../shared/roster.js';
import type { ServerToClient } from '../shared/signaling.js';
import { PeerLink, SignalingClient } from './net.js';

export type LobbyPhase = 'connecting' | 'lobby' | 'closed';

export interface LogEntry {
  time: string;
  dir: 'in' | 'out' | 'info';
  text: string;
}

export interface LobbyState {
  phase: LobbyPhase;
  role: 'host' | 'client';
  status: string;
  code: string;
  myId: string;
  hostId: string;
  roster: Roster | null;
  closedReason: string;
  selfLeft: boolean;
  log: LogEntry[];
}

const PING_EVERY_MS = 1000;
const ROSTER_REFRESH_EVERY = 2;
const JOIN_TIMEOUT_MS = 15000;
const MAX_LOG = 80;

export class Lobby {
  readonly state: LobbyState;
  private signaling: SignalingClient | null = null;
  private links = new Map<string, PeerLink>();
  private listeners = new Set<(s: LobbyState) => void>();
  private pings = new Map<string, number>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private mySlot = NO_SLOT;
  private pingTicks = 0;
  private emitScheduled = false;

  private constructor(
    role: 'host' | 'client',
    private readonly name: string,
    private readonly wsUrl: string,
    code = '',
  ) {
    this.state = {
      phase: 'connecting',
      role,
      status: 'Connecting to server…',
      code,
      myId: '',
      hostId: '',
      roster: null,
      closedReason: '',
      selfLeft: false,
      log: [],
    };
  }

  static create(name: string, wsUrl: string): Lobby {
    const lobby = new Lobby('host', name, wsUrl);
    void lobby.start(() => lobby.signaling!.send({ type: 'create_room' }));
    return lobby;
  }

  static join(name: string, code: string, wsUrl: string): Lobby {
    const lobby = new Lobby('client', name, wsUrl, code);
    void lobby.start(() => lobby.signaling!.send({ type: 'join_room', code }));
    return lobby;
  }

  onChange(fn: (s: LobbyState) => void): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  leave(): void {
    if (this.state.phase === 'closed') return;
    for (const link of this.links.values()) link.send(this.msg(MsgType.LEAVE, {}));
    this.signaling?.send({ type: 'leave' });
    this.state.selfLeft = true;
    this.close('You left the room.');
  }

  // ---------------- Startup ----------------

  private async start(first: () => void): Promise<void> {
    try {
      this.signaling = await SignalingClient.connect(this.wsUrl);
    } catch {
      this.close("Can't reach the server. Is it running?");
      return;
    }
    this.info('connected to signaling server');
    this.signaling.onMessage((m) => this.onSignaling(m));
    this.signaling.onClose(() => {
      if (this.state.phase === 'connecting') this.close('Lost connection to the server.');
      else if (this.state.phase === 'lobby') this.info('signaling server gone; existing peer links keep working');
    });
    first();
    if (this.state.role === 'client') {
      this.timers.push(
        setTimeout(() => {
          if (this.state.phase === 'connecting') {
            this.close("Couldn't open a direct connection to the host (NAT or firewall?).");
          }
        }, JOIN_TIMEOUT_MS),
      );
    }
  }

  private onSignaling(m: ServerToClient): void {
    switch (m.type) {
      case 'room_created':
        this.state.code = m.code;
        this.state.myId = this.state.hostId = m.peerId;
        this.mySlot = 0;
        this.state.roster = createRoster(m.peerId, this.name);
        this.state.phase = 'lobby';
        this.log('in', `room_created ${m.code}`);
        this.info('you are the host and own the player list');
        this.timers.push(setInterval(() => this.hostPingTick(), PING_EVERY_MS));
        return this.emit();

      case 'room_joined':
        this.state.code = m.code;
        this.state.myId = m.peerId;
        this.state.hostId = m.hostId;
        this.state.status = 'Opening WebRTC connection to the host…';
        this.log('in', `room_joined, host ${short(m.hostId)}`);
        this.links.set(m.hostId, this.makeLink(m.hostId, true));
        return this.emit();

      case 'signal': {
        let link = this.links.get(m.from);
        if (!link && this.state.role === 'host' && m.kind === 'offer') {
          link = this.makeLink(m.from, false);
          this.links.set(m.from, link);
        }
        link?.handleSignal(m.kind, m.data);
        return;
      }

      case 'peer_joined':
        if (this.state.role === 'host') this.log('in', `peer_joined ${short(m.peerId)}`);
        return;

      case 'peer_left':
        if (this.state.role === 'host') {
          this.log('in', `peer_left ${short(m.peerId)}`);
          this.links.get(m.peerId)?.close();
        }
        return;

      case 'room_closed':
        return this.close('The host closed the room.');

      case 'error':
        if (m.reason === 'unknown_room') return this.close(`Room ${this.state.code} doesn't exist or has closed.`);
        if (m.reason === 'room_full') return this.close('The room is full (6 players max).');
        this.log('in', `server error: ${m.reason}`);
        return;
    }
  }

  // ---------------- WebRTC links ----------------

  private makeLink(remoteId: string, initiator: boolean): PeerLink {
    let iceIn = 0;
    let iceOut = 0;
    const link: PeerLink = new PeerLink(remoteId, this.signaling!, initiator, {
      onSignal: (dir, kind) => {
        if (kind === 'ice' && (dir === 'in' ? iceIn++ : iceOut++) > 0) return;
        const what = kind === 'ice' ? 'ICE candidates' : kind.toUpperCase();
        this.log(dir, `${what} ${dir === 'in' ? 'from' : 'to'} ${short(remoteId)} (via server)`);
      },
      onOpen: () => {
        this.info(`data channels to ${short(remoteId)} open (direct, no server)`);
        if (this.state.role === 'client') {
          this.state.status = 'Waiting for the host to let you in…';
          this.sendTo(link, MsgType.JOIN, { name: this.name, peerId: this.state.myId });
          this.emit();
        }
      },
      onMessage: (msg) => this.onPeerMessage(link, msg),
      onClose: () => this.onLinkClosed(remoteId),
    });
    return link;
  }

  private onPeerMessage(link: PeerLink, msg: Message): void {
    const quiet =
      msg.t === MsgType.PING ||
      msg.t === MsgType.PONG ||
      (msg.t === MsgType.ROSTER && msg.p.version === this.state.roster?.version);
    if (!quiet) this.log('in', describe(msg, link.remoteId));
    if (this.state.role === 'host') this.onHostMessage(link, msg);
    else this.onClientMessage(link, msg);
  }

  private onHostMessage(link: PeerLink, msg: Message): void {
    const roster = this.state.roster!;
    switch (msg.t) {
      case MsgType.JOIN: {
        const res = addPlayer(roster, link.remoteId, msg.p.name);
        if (!res.ok) {
          this.sendTo(link, MsgType.JOIN_REJECT, { reason: res.reason });
          setTimeout(() => link.close(), 500);
          return;
        }
        this.state.roster = res.roster;
        this.sendTo(link, MsgType.JOIN_ACK, { slot: res.entry.slot, team: res.entry.team, roster: this.withPings() });
        this.broadcastRoster(link.remoteId);
        return this.emit();
      }
      case MsgType.PONG:
        this.pings.set(link.remoteId, Math.max(0, Math.round(performance.now() - msg.p[0])));
        return;
      case MsgType.PING:
        return this.sendTo(link, MsgType.PONG, msg.p);
      case MsgType.LEAVE:
        return link.close();
    }
  }

  private onClientMessage(link: PeerLink, msg: Message): void {
    switch (msg.t) {
      case MsgType.JOIN_ACK:
        this.mySlot = msg.p.slot;
        this.state.roster = msg.p.roster;
        this.state.phase = 'lobby';
        this.info(`joined as player #${msg.p.slot + 1}`);
        return this.emit();
      case MsgType.JOIN_REJECT:
        return this.close('The room is full (6 players max).');
      case MsgType.ROSTER:
        if (!this.state.roster || msg.p.version >= this.state.roster.version) {
          this.state.roster = msg.p;
          this.emit();
        }
        return;
      case MsgType.PING:
        return this.sendTo(link, MsgType.PONG, msg.p);
      case MsgType.LEAVE:
        return this.close('The host closed the room.');
    }
  }

  private onLinkClosed(remoteId: string): void {
    this.links.delete(remoteId);
    this.pings.delete(remoteId);
    if (this.state.phase === 'closed') return;
    if (this.state.role === 'host') {
      const before = this.state.roster!;
      this.state.roster = removePlayer(before, remoteId);
      if (this.state.roster !== before) {
        this.info(`${nameOf(before, remoteId)} left`);
        this.broadcastRoster();
        this.emit();
      }
    } else if (remoteId === this.state.hostId) {
      this.close(this.state.phase === 'lobby' ? 'Lost connection to the host.' : "Couldn't connect to the host.");
    }
  }

  // ---------------- Host ----------------

  private hostPingTick(): void {
    const t0 = Math.round(performance.now());
    for (const link of this.links.values()) if (link.isOpen) this.sendTo(link, MsgType.PING, [t0], false);
    if (++this.pingTicks % ROSTER_REFRESH_EVERY === 0 && this.links.size > 0) {
      this.broadcastRoster(undefined, false);
      this.emit();
    }
  }

  private withPings(): Roster {
    const r = this.state.roster!;
    return { ...r, players: r.players.map((p) => ({ ...p, pingMs: this.pings.get(p.peerId) })) };
  }

  private broadcastRoster(except?: string, logIt = true): void {
    this.state.roster = this.withPings();
    for (const link of this.links.values()) {
      if (link.remoteId !== except && link.isOpen) this.sendTo(link, MsgType.ROSTER, this.state.roster, logIt);
    }
  }

  // ---------------- Helpers ----------------

  private msg<K extends keyof PayloadMap>(t: K, p: PayloadMap[K]): Message {
    return { t, e: 0, s: this.mySlot, p } as Message;
  }

  private sendTo<K extends keyof PayloadMap>(
    link: PeerLink,
    t: K,
    p: PayloadMap[K],
    logIt = t !== MsgType.PING && t !== MsgType.PONG,
  ): void {
    const m = this.msg(t, p);
    link.send(m);
    if (logIt) this.log('out', describe(m, link.remoteId));
  }

  private close(reason: string): void {
    if (this.state.phase === 'closed') return;
    this.state.phase = 'closed';
    this.state.closedReason = reason;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const link of [...this.links.values()]) link.close();
    this.links.clear();
    this.signaling?.close();
    this.emit();
  }

  private info(text: string): void {
    this.log('info', text);
  }

  private log(dir: LogEntry['dir'], text: string): void {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    this.state.log.push({ time, dir, text });
    if (this.state.log.length > MAX_LOG) this.state.log.shift();
    this.emit();
  }

  /** Several changes in one tick are merged into a single redraw. */
  private emit(): void {
    if (this.emitScheduled) return;
    this.emitScheduled = true;
    queueMicrotask(() => {
      this.emitScheduled = false;
      for (const fn of this.listeners) fn(this.state);
    });
  }
}

function short(peerId: string): string {
  return peerId.slice(0, 6);
}

function nameOf(roster: Roster, peerId: string): string {
  return roster.players.find((p) => p.peerId === peerId)?.name ?? short(peerId);
}

function describe(m: Message, peerId: string): string {
  const name = MSG_NAMES[m.t] ?? `?${m.t}`;
  const target = short(peerId);
  switch (m.t) {
    case MsgType.JOIN:
      return `${name} "${m.p.name}" · ${target}`;
    case MsgType.JOIN_ACK:
      return `${name} player #${m.p.slot + 1} · ${target}`;
    case MsgType.ROSTER:
      return `${name} v${m.p.version}, ${m.p.players.length} players · ${target}`;
    default:
      return `${name} · ${target}`;
  }
}
