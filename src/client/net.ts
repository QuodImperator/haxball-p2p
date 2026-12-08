// Browser networking:
//  - SignalingClient: WebSocket to the signaling server
//  - PeerLink: direct WebRTC connection to another peer with two channels (control and game).

import {
  channelFor,
  decodeMessage,
  encodeMessage,
  type ChannelName,
  type Message,
} from '../shared/protocol.js';
import type { ClientToServer, ServerToClient, SignalKind } from '../shared/signaling.js';

const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

export class SignalingClient {
  private handlers = new Set<(m: ServerToClient) => void>();
  private closeHandlers = new Set<() => void>();

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (e) => {
      let msg: ServerToClient;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      for (const h of this.handlers) h(msg);
    };
    ws.onclose = () => {
      for (const h of this.closeHandlers) h();
    };
  }

  static connect(url: string, timeoutMs = 8000): Promise<SignalingClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('timeout'));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new SignalingClient(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('signaling_unreachable'));
      };
    });
  }

  send(msg: ClientToServer): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  onMessage(fn: (m: ServerToClient) => void): void {
    this.handlers.add(fn);
  }

  onClose(fn: () => void): void {
    this.closeHandlers.add(fn);
  }

  close(): void {
    this.handlers.clear();
    this.closeHandlers.clear();
    this.ws.close();
  }
}

export interface LinkHandlers {
  onOpen(): void;
  onMessage(msg: Message, channel: ChannelName): void;
  onClose(): void;
  onSignal?(direction: 'in' | 'out', kind: SignalKind): void;
}

/**
 * WebRTC connection to one peer. The joining player starts it (makes the offer) and the host answers.
 * Signals are handled in order; ICE candidates that arrive before the remote description
 * are queued and added afterwards.
 */
export class PeerLink {
  readonly pc: RTCPeerConnection;
  private channels: Partial<Record<ChannelName, RTCDataChannel>> = {};
  private queue: Promise<void> = Promise.resolve();
  private pendingIce: RTCIceCandidateInit[] = [];
  private opened = false;
  private closed = false;

  constructor(
    readonly remoteId: string,
    private readonly signaling: SignalingClient,
    initiator: boolean,
    private readonly h: LinkHandlers,
  ) {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) this.sendSignal('ice', e.candidate.toJSON());
    };
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState;
      if (s === 'failed' || s === 'closed') this.close();
    };
    if (initiator) {
      this.setupChannel(this.pc.createDataChannel('control', { ordered: true }));
      this.setupChannel(this.pc.createDataChannel('game', { ordered: false, maxRetransmits: 0 }));
      this.enqueue(async () => {
        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.sendSignal('offer', { sdp: offer.sdp });
      });
    } else {
      this.pc.ondatachannel = (e) => this.setupChannel(e.channel);
    }
  }

  get isOpen(): boolean {
    return this.opened && !this.closed;
  }

  handleSignal(kind: SignalKind, data: unknown): void {
    this.h.onSignal?.('in', kind);
    this.enqueue(async () => {
      if (kind === 'offer' || kind === 'answer') {
        const sdp = (data as { sdp?: unknown } | null)?.sdp;
        if (typeof sdp !== 'string') return;
        await this.pc.setRemoteDescription({ type: kind, sdp });
        for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
        if (kind === 'offer') {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.sendSignal('answer', { sdp: answer.sdp });
        }
      } else {
        const candidate = data as RTCIceCandidateInit;
        if (!this.pc.remoteDescription) this.pendingIce.push(candidate);
        else await this.pc.addIceCandidate(candidate).catch(() => {});
      }
    });
  }

  send(msg: Message): void {
    const ch = this.channels[channelFor(msg.t)];
    if (ch?.readyState === 'open') ch.send(encodeMessage(msg) as Uint8Array<ArrayBuffer>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const ch of Object.values(this.channels)) ch?.close();
    this.pc.close();
    this.h.onClose();
  }

  private setupChannel(ch: RTCDataChannel): void {
    const name = ch.label as ChannelName;
    if (name !== 'control' && name !== 'game') return;
    ch.binaryType = 'arraybuffer';
    this.channels[name] = ch;
    ch.onopen = () => {
      if (!this.opened && this.channels.control?.readyState === 'open') {
        this.opened = true;
        this.h.onOpen();
      }
    };
    ch.onclose = () => {
      if (name === 'control') this.close();
    };
    ch.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer)) return;
      const msg = decodeMessage(new Uint8Array(e.data));
      if (msg) this.h.onMessage(msg, name);
    };
  }

  private sendSignal(kind: SignalKind, data: unknown): void {
    if (this.closed) return;
    this.h.onSignal?.('out', kind);
    this.signaling.send({ type: 'signal', to: this.remoteId, kind, data });
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err) => {
      console.warn('WebRTC signal error', err);
    });
  }
}
