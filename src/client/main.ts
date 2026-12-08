// UI: start screen, connecting, room (lobby), closed.

import { MAX_PLAYERS, Team, type RosterEntry } from '../shared/protocol.js';
import { MAX_NAME_LENGTH, cleanName } from '../shared/roster.js';
import { ROOM_CODE_LENGTH, normalizeRoomCode } from '../shared/signaling.js';
import { Lobby, type LobbyState, type LogEntry } from './lobby.js';
import { TEAM_COLORS, drawPitch } from './pitch.js';

const app = document.getElementById('app')!;
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const NAME_KEY = 'haxball-p2p.name';

let lobby: Lobby | null = null;
let screen: 'home' | 'connecting' | 'lobby' | 'closed' | null = null;
let lanOrigin: string | null = null;

// When the page is opened on localhost, the invite link should use the LAN address instead.
fetch('/api/info')
  .then((r) => r.json())
  .then((info: { lanOrigins?: string[] }) => {
    lanOrigin = info.lanOrigins?.[0] ?? null;
    if (lobby && screen === 'lobby') updateRoom(lobby.state);
  })
  .catch(() => {});

// ---------------- Helpers ----------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function loadName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    /* private window or storage blocked */
  }
}

function invitedCode(): string {
  return normalizeRoomCode(new URLSearchParams(location.search).get('room') ?? '');
}

function isLocalhost(): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

function inviteLink(code: string): string {
  const origin = isLocalhost() && lanOrigin ? lanOrigin : location.origin;
  return `${origin}${location.pathname}?room=${code}`;
}

async function copyText(text: string, input?: HTMLInputElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // The Clipboard API isn't available on plain http:// LAN addresses; fall back to selecting.
    if (!input) return false;
    input.select();
    return document.execCommand('copy');
  }
}

function setUrlRoom(code: string | null): void {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

/** Full-screen pitch behind the dialogs. */
function backdrop(): string {
  return '<canvas class="backdrop" id="backdrop" aria-hidden="true"></canvas>';
}

function drawBackdrop(): void {
  const c = document.querySelector<HTMLCanvasElement>('#backdrop');
  if (c) drawPitch(c, null, '', true);
}

// ---------------- Start screen ----------------

function renderHome(error = ''): void {
  screen = 'home';
  const code = invitedCode();
  const name = loadName();
  const joinPart = `
    <form id="join-form" class="row">
      <input id="code" class="code" type="text" maxlength="${ROOM_CODE_LENGTH}" placeholder="Room code" value="${esc(code)}" autocomplete="off" spellcheck="false" aria-label="Room code" />
      <button type="submit">Join</button>
    </form>`;
  app.innerHTML = `
    ${backdrop()}
    <div class="dialog home">
      <h1>HaxBall P2P</h1>
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
      ${code ? `<p>You've been invited to room <b>${esc(code)}</b>.</p>` : ''}
      <label class="field">
        <span>Nick</span>
        <input id="name" type="text" maxlength="${MAX_NAME_LENGTH}" value="${esc(name)}" autocomplete="nickname" />
      </label>
      ${
        code
          ? `${joinPart}<p class="alt">or <a href="#" id="create">create your own room</a></p>`
          : `<button id="create" class="wide">Create room</button><div class="sep">or join one</div>${joinPart}`
      }
    </div>`;
  drawBackdrop();

  const nameInput = app.querySelector<HTMLInputElement>('#name')!;
  const codeInput = app.querySelector<HTMLInputElement>('#code')!;
  const getName = () => {
    const n = cleanName(nameInput.value, '');
    saveName(n);
    return cleanName(n);
  };
  codeInput.addEventListener('input', () => {
    codeInput.value = normalizeRoomCode(codeInput.value);
    codeInput.classList.remove('invalid');
  });
  app.querySelector('#create')!.addEventListener('click', (e) => {
    e.preventDefault();
    setUrlRoom(null);
    startLobby(Lobby.create(getName(), wsUrl));
  });
  app.querySelector('#join-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    const c = normalizeRoomCode(codeInput.value);
    if (c.length !== ROOM_CODE_LENGTH) {
      codeInput.classList.add('invalid');
      codeInput.focus();
      return;
    }
    startLobby(Lobby.join(getName(), c, wsUrl));
  });
  (name && code ? app.querySelector<HTMLButtonElement>('#join-form button')! : nameInput).focus();
}

function startLobby(l: Lobby): void {
  lobby = l;
  l.onChange(render);
}

// ---------------- Connecting ----------------

function renderConnecting(s: LobbyState): void {
  if (screen !== 'connecting') {
    screen = 'connecting';
    app.innerHTML = `
      ${backdrop()}
      <div class="dialog">
        <h1>${s.role === 'host' ? 'Creating room' : `Joining ${esc(s.code)}`}</h1>
        <p id="status"></p>
        <div class="buttons"><button id="cancel" class="plain">Cancel</button></div>
      </div>`;
    drawBackdrop();
    app.querySelector('#cancel')!.addEventListener('click', () => lobby?.leave());
  }
  app.querySelector('#status')!.textContent = s.status;
}

// ---------------- Room ----------------

function mountRoom(s: LobbyState): void {
  screen = 'lobby';
  setUrlRoom(s.code);
  app.innerHTML = `
    <div class="room">
      <canvas id="pitch" class="pitch" aria-label="Pitch with players on their kickoff spots"></canvas>
      <div class="panel">
        <div class="bar">
          <span class="title">Room <button id="code-btn" class="code-btn" title="Copy code">${esc(s.code)}</button></span>
          <span id="count" class="count"></span>
          <div class="invite">
            <input id="invite" type="text" readonly aria-label="Invite link" />
            <button id="copy">Copy link</button>
          </div>
          <button id="leave" class="plain">Leave</button>
        </div>
        <p id="hint" class="hint" hidden></p>
        <div class="cols">
          <section class="team">
            <h2 style="color:${TEAM_COLORS[Team.RED]}">Red</h2>
            <ul id="team-red"></ul>
          </section>
          <section class="team">
            <h2 style="color:${TEAM_COLORS[Team.BLUE]}">Blue</h2>
            <ul id="team-blue"></ul>
          </section>
          <section class="log">
            <h2>Network log</h2>
            <ol id="log"></ol>
          </section>
        </div>
        <div class="foot">
          <span id="foot-text"></span>
          <button id="start" disabled title="Gameplay isn't implemented yet">Start game</button>
        </div>
      </div>
    </div>`;

  const inviteInput = app.querySelector<HTMLInputElement>('#invite')!;
  const copyBtn = app.querySelector<HTMLButtonElement>('#copy')!;
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(inviteInput.value, inviteInput);
    copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => (copyBtn.textContent = 'Copy link'), 1500);
  });
  inviteInput.addEventListener('focus', () => inviteInput.select());
  const codeBtn = app.querySelector<HTMLButtonElement>('#code-btn')!;
  codeBtn.addEventListener('click', async () => {
    if (await copyText(s.code)) {
      codeBtn.classList.add('copied');
      setTimeout(() => codeBtn.classList.remove('copied'), 1000);
    }
  });
  app.querySelector('#leave')!.addEventListener('click', () => lobby?.leave());
}

function playerRow(p: RosterEntry, s: LobbyState): string {
  const isHost = s.roster?.hostSlot === p.slot;
  const me = p.peerId === s.myId;
  const ping = isHost ? '' : p.pingMs === undefined ? '-' : String(p.pingMs);
  const tags = [isHost ? 'host' : '', me ? 'you' : ''].filter(Boolean).join(', ');
  return `
    <li class="${me ? 'me' : ''}">
      <span class="disc" style="background:${TEAM_COLORS[p.team]}">${p.slot + 1}</span>
      <span class="name">${esc(p.name)}</span>
      ${tags ? `<span class="tags">${tags}</span>` : ''}
      <span class="ping" title="Round trip to the host, ms">${ping}</span>
    </li>`;
}

function logRow(e: LogEntry): string {
  const arrow = e.dir === 'in' ? '&larr;' : e.dir === 'out' ? '&rarr;' : '&middot;';
  return `<li class="${e.dir}"><time>${esc(e.time)}</time> <b>${arrow}</b> ${esc(e.text)}</li>`;
}

let lastLogLength = -1;

function updateRoom(s: LobbyState): void {
  const players = s.roster?.players ?? [];
  const link = inviteLink(s.code);
  const inviteInput = app.querySelector<HTMLInputElement>('#invite')!;
  if (inviteInput.value !== link) inviteInput.value = link;

  const hint = app.querySelector<HTMLElement>('#hint')!;
  const localOnly = isLocalhost() && new URL(link).hostname === location.hostname;
  hint.hidden = !localOnly;
  hint.textContent = localOnly
    ? 'This link only works on this computer. For other devices, open the page using the network address the server printed.'
    : '';

  app.querySelector('#count')!.textContent = `${players.length}/${MAX_PLAYERS}`;
  for (const [team, id] of [[Team.RED, '#team-red'], [Team.BLUE, '#team-blue']] as const) {
    const members = players.filter((p) => p.team === team);
    app.querySelector(id)!.innerHTML = members.length
      ? members.map((p) => playerRow(p, s)).join('')
      : '<li class="empty">nobody yet</li>';
  }
  app.querySelector('#foot-text')!.textContent =
    s.role === 'host'
      ? players.length < 2
        ? 'Send the link to someone so they can join.'
        : 'Gameplay comes in the next phase.'
      : 'Waiting for the host.';
  app.querySelector<HTMLElement>('#start')!.hidden = s.role !== 'host';

  drawPitch(app.querySelector<HTMLCanvasElement>('#pitch')!, s.roster, s.myId, true);

  const logEl = app.querySelector<HTMLOListElement>('#log')!;
  if (s.log.length !== lastLogLength) {
    lastLogLength = s.log.length;
    const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 30;
    logEl.innerHTML = s.log.map(logRow).join('');
    if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
  }
}

// ---------------- Closed ----------------

function renderClosed(s: LobbyState): void {
  setUrlRoom(null);
  lastLogLength = -1;
  if (s.selfLeft) {
    lobby = null;
    return renderHome();
  }
  screen = 'closed';
  app.innerHTML = `
    ${backdrop()}
    <div class="dialog">
      <h1>Disconnected</h1>
      <p id="reason">${esc(s.closedReason)}</p>
      <div class="buttons"><button id="home">Back</button></div>
    </div>`;
  drawBackdrop();
  app.querySelector('#home')!.addEventListener('click', () => {
    lobby = null;
    renderHome();
  });
}

// ---------------- Main ----------------

function render(s: LobbyState): void {
  if (s.phase === 'connecting') return renderConnecting(s);
  if (s.phase === 'closed') return renderClosed(s);
  if (screen !== 'lobby') mountRoom(s);
  updateRoom(s);
}

window.addEventListener('resize', () => {
  if (lobby && screen === 'lobby') {
    drawPitch(app.querySelector<HTMLCanvasElement>('#pitch')!, lobby.state.roster, lobby.state.myId, true);
  } else {
    drawBackdrop();
  }
});
window.addEventListener('pagehide', () => lobby?.leave());

renderHome();
