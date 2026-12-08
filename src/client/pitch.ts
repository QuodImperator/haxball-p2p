// Draws the pitch

import { Team, type Roster } from '../shared/protocol.js';

export const TEAM_COLORS = { [Team.RED]: '#e56e56', [Team.BLUE]: '#5689e5' } as const;

const W = 1000;
const H = 500;
const MARGIN = 60;
const GOAL_WIDTH = 120;
const GOAL_DEPTH = 28;
const OUTSIDE = '#5b7349';
const GRASS = '#718c5a';
const LINE = '#c7e6bd';

/**
 * fill = false: the canvas is as wide as its CSS box and its height follows the pitch's aspect ratio.
 * fill = true: the canvas keeps its CSS size (e.g. full screen) and the pitch is centered inside it.
 */
export function drawPitch(canvas: HTMLCanvasElement, roster: Roster | null, myPeerId: string, fill = false): void {
  const fullW = W + 2 * MARGIN;
  const fullH = H + 2 * MARGIN;
  const cssW = canvas.clientWidth || 600;
  let cssH: number;
  let scale: number;
  if (fill) {
    cssH = canvas.clientHeight || 400;
    scale = Math.min(cssW / fullW, cssH / fullH);
  } else {
    scale = cssW / fullW;
    cssH = fullH * scale;
    canvas.style.height = `${cssH}px`;
  }
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = OUTSIDE;
  ctx.fillRect(0, 0, cssW, cssH);
  const ox = (cssW - fullW * scale) / 2 + MARGIN * scale;
  const oy = (cssH - fullH * scale) / 2 + MARGIN * scale;
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, ox * dpr, oy * dpr);
  ctx.lineJoin = 'round';

  // For readibilty on small screens
  const DISC_R = Math.max(15, 9 / scale);
  const BALL_R = Math.max(10, 5 / scale);
  const NUM_FONT = Math.max(15, 9 / scale);
  const NAME_FONT = Math.max(15, 10 / scale);

  ctx.fillStyle = GRASS;
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = LINE;
  ctx.lineWidth = 3;
  ctx.strokeRect(0, 0, W, H);
  ctx.beginPath();
  ctx.moveTo(W / 2, 0);
  ctx.lineTo(W / 2, H);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, 80, 0, Math.PI * 2);
  ctx.stroke();

  // Goals
  for (const [x, dir, color] of [[0, -1, TEAM_COLORS[Team.RED]], [W, 1, TEAM_COLORS[Team.BLUE]]] as const) {
    const y0 = H / 2 - GOAL_WIDTH / 2;
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.lineTo(x + dir * GOAL_DEPTH, y0 + 6);
    ctx.lineTo(x + dir * GOAL_DEPTH, y0 + GOAL_WIDTH - 6);
    ctx.lineTo(x, y0 + GOAL_WIDTH);
    ctx.stroke();
    for (const py of [y0, y0 + GOAL_WIDTH]) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, py, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, BALL_R, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  const players = roster?.players ?? [];
  for (const team of [Team.RED, Team.BLUE] as const) {
    const members = players.filter((p) => p.team === team).sort((a, b) => a.slot - b.slot);
    members.forEach((p, i) => {
      const x = team === Team.RED ? W * 0.25 : W * 0.75;
      const y = (H / (members.length + 1)) * (i + 1);
      const me = p.peerId === myPeerId;
      ctx.fillStyle = TEAM_COLORS[team];
      ctx.strokeStyle = me ? '#fff' : '#000';
      ctx.lineWidth = me ? 3 : 2;
      ctx.beginPath();
      ctx.arc(x, y, DISC_R, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `bold ${NUM_FONT}px Arial, Helvetica, sans-serif`;
      ctx.fillText(String(p.slot + 1), x, y + 1);

      ctx.font = `${NAME_FONT}px Arial, Helvetica, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillText(p.name, x, y + DISC_R + 5);
    });
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
