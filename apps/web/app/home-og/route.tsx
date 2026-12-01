import { ImageResponse } from 'next/og';
import { OG, boxMark, iconImg, loadGeistFonts, localImage, sprite } from '@/lib/og';

// A still of the home-page hero (headline + the pixel stack of boxes), so a
// shared link to agent-box.sh matches the site. Served at /home-og;
// public/home.html's OG meta tags point here.

// Content is fixed, so prerender the image at build time and serve it cached.
export const dynamic = 'force-static';

const sans = 'Geist';
const pixel = 'Pixelify Sans';
// Pixels of the image per sprite pixel.
const PX = 9;

const C = { marco: '#128a4f', sara: '#2f6ad0', dev: '#6250d6', kenji: '#b07d12' };
const LED = { run: '#28a745', wait: '#e0a526', pr: '#6250d6' };

// The hero scene of the design (pixels-v7.js): sprite, x, y, owner, status light.
const SCENE: ['box' | 'bot' | 'spark' | 'plus', number, number, string?, string?][] = [
  ['box', 2, 43, C.marco, LED.run],
  ['box', 16, 43, C.sara, LED.wait],
  ['box', 30, 43, C.marco, LED.run],
  ['box', 9, 30, C.dev, LED.pr],
  ['box', 23, 30, C.kenji, LED.run],
  ['box', 16, 17, C.marco, LED.run],
  ['bot', 15, 2, C.marco, LED.run],
  ['spark', 4, 20],
  ['plus', 36, 12],
  ['spark', 37, 26],
  ['plus', 8, 9],
  ['plus', 1, 35],
];

// The faint pixel field behind the page, as a fixed scatter around the scene.
const FIELD_COLORS = ['#16181c', C.marco, C.sara, C.dev, '#d09616'];
function field(): { x: number; y: number; color: string; opacity: number }[] {
  const rnd = (i: number, j: number, s: number) => {
    const n = Math.sin(i * 127.1 + j * 311.7 + s * 74.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const cells = [];
  for (let i = 0; i < 63; i++) {
    for (let j = 0; j < 34; j++) {
      const x = i * 19;
      const density = x > 720 ? 0.4 : x < 36 ? 0.3 : 0;
      if (rnd(i, j, 1) > density) continue;
      const tinted = rnd(i, j, 2) > 0.82;
      cells.push({
        x,
        y: j * 19,
        color: FIELD_COLORS[tinted ? 1 + Math.floor(rnd(i, j, 3) * 4) : 0]!,
        opacity: 0.04 + rnd(i, j, 4) * (tinted ? 0.22 : 0.06),
      });
    }
  }
  return cells;
}

function LogoItem({ src, label }: { src: string | null; label: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
      {iconImg(src)}
      <div style={{ fontSize: 22, color: OG.ink }}>{label}</div>
    </div>
  );
}

export async function GET() {
  const [fonts, claude, codex, opencode, docker, hetzner, vercel] = await Promise.all([
    loadGeistFonts(),
    localImage('assets/agent-claude.png'),
    localImage('assets/agent-codex.png'),
    localImage('assets/agent-opencode.png'),
    localImage('assets/brands/docker.svg'),
    localImage('assets/brands/hetzner.svg'),
    localImage('assets/brands/vercel.svg'),
  ]);

  return new ImageResponse(
    <div
      style={{
        position: 'relative',
        display: 'flex',
        width: '100%',
        height: '100%',
        padding: '52px 64px 0',
        backgroundColor: OG.paper,
        fontFamily: sans,
      }}
    >
      {field().map((c, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            left: c.x,
            top: c.y,
            width: 17,
            height: 17,
            backgroundColor: c.color,
            opacity: c.opacity,
          }}
        />
      ))}

      <div style={{ display: 'flex', flexDirection: 'column', width: 700 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          {boxMark(OG.ink, 38)}
          <div style={{ fontFamily: pixel, fontSize: 34, color: OG.ink }}>agentbox</div>
        </div>
        <div
          style={{
            fontSize: 64,
            fontWeight: 600,
            color: OG.ink,
            lineHeight: 1.06,
            letterSpacing: '-0.035em',
            marginTop: 38,
          }}
        >
          From local sandboxes to software factory, centered around you, the developer
        </div>
        <div style={{ fontSize: 26, color: '#3d434c', marginTop: 24, lineHeight: 1.4 }}>
          Free, open source and self-hosted.
        </div>
        <div style={{ display: 'flex', gap: 28, marginTop: 'auto', marginBottom: 48 }}>
          <LogoItem src={claude} label="Claude Code" />
          <LogoItem src={codex} label="Codex" />
          <LogoItem src={opencode} label="OpenCode" />
        </div>
      </div>

      <div
        style={{
          position: 'absolute',
          right: 48,
          top: 40,
          display: 'flex',
          width: 44 * PX,
          height: 58 * PX,
        }}
      >
        {SCENE.map(([name, x, y, owner, led], i) => {
          const s = sprite(name, owner, led);
          return (
            <img
              key={i}
              src={s.src}
              width={s.w * PX}
              height={s.h * PX}
              style={{ position: 'absolute', left: x * PX, top: y * PX }}
            />
          );
        })}
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 56 * PX,
            width: 44 * PX,
            height: PX,
            backgroundColor: OG.ink,
          }}
        />
      </div>
      <div
        style={{
          position: 'absolute',
          right: 48,
          bottom: 22,
          display: 'flex',
          gap: 24,
          width: 396,
        }}
      >
        <LogoItem src={docker} label="Docker" />
        <LogoItem src={hetzner} label="Hetzner" />
        <LogoItem src={vercel} label="Vercel" />
      </div>
    </div>,
    { width: 1200, height: 630, fonts: fonts.length ? fonts : undefined },
  );
}
