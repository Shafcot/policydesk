// A few seconds of confetti and balloons on everyone's screen when anybody makes a sale.
// The person who made the sale sees it straight away; teammates see it within ~20 seconds (checked in the background).
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';

type Sale = { id: string; line: string; premium: number | string; soldAt: string; agentName: string | null };
const SEEN = 'bliss.celebrated';
const seen = () => { try { return localStorage.getItem(SEEN) ?? ''; } catch { return ''; } };
const markSeen = (id: string) => { try { localStorage.setItem(SEEN, id); } catch { /* private window */ } };

/** Call after a sale is saved on this screen, so the celebration doesn't wait for the background check. */
export const celebrateSale = () => window.dispatchEvent(new Event('bliss:sale'));

export function Celebration() {
  const q = useQuery({ queryKey: ['latest-sale'], queryFn: () => api<Sale | null>('/meta/latest-sale'), refetchInterval: 20_000, refetchIntervalInBackground: false });
  const [show, setShow] = useState<Sale | null>(null);
  const first = useRef(true);

  useEffect(() => {
    const on = () => { void q.refetch(); };
    window.addEventListener('bliss:sale', on);
    return () => window.removeEventListener('bliss:sale', on);
  }, [q]);

  useEffect(() => {
    const s = q.data;
    if (q.isFetching && !s) return;
    // On first load, sales made before this screen opened (older than a minute) aren't replayed.
    if (first.current) {
      first.current = false;
      if (s && Date.now() - new Date(s.soldAt).getTime() > 60e3) { markSeen(s.id); return; }
    }
    if (!s || s.id === seen()) return;
    markSeen(s.id);
    setShow(s);
  }, [q.data, q.isFetching]);

  useEffect(() => {
    if (!show) return;
    const t = setTimeout(() => setShow(null), 6000);
    return () => clearTimeout(t);
  }, [show]);

  if (!show) return null;
  const premium = `$${Math.round(Number(show.premium)).toLocaleString('en-US')}`;
  return (
    <div className="celebrate" role="status" aria-live="polite" onClick={() => setShow(null)}>
      <Confetti />
      <div className="celebrate-card">
        <div className="celebrate-emoji" aria-hidden="true">🎉</div>
        <b>New sale!</b>
        <span>{show.agentName ?? 'The team'} just sold {show.line} · {premium}</span>
      </div>
    </div>
  );
}

/** Canvas confetti + rising balloons. Skipped for people who prefer reduced motion. */
function Confetti() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth, H = window.innerHeight;
    cv.width = W * dpr; cv.height = H * dpr; ctx.scale(dpr, dpr);
    const colors = ['#3487F6', '#70EB2D', '#FFC83D', '#FF5A7A', '#9B6BFF', '#2FD4C9'];
    const pieces = Array.from({ length: 180 }, () => ({
      x: W / 2 + (Math.random() - 0.5) * W * 0.3, y: H * 0.35, vx: (Math.random() - 0.5) * 16, vy: -Math.random() * 14 - 4,
      w: 6 + Math.random() * 6, h: 8 + Math.random() * 8, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.3, c: colors[Math.floor(Math.random() * colors.length)],
    }));
    const balloons = Array.from({ length: 9 }, (_, i) => ({ x: (W / 10) * (i + 0.5) + (Math.random() - 0.5) * 40, y: H + 60 + Math.random() * 200, s: 1.4 + Math.random() * 1.4, c: colors[i % colors.length], ph: Math.random() * 6 }));
    let raf = 0; const t0 = performance.now();
    const frame = (t: number) => {
      const el = (t - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      for (const b of balloons) {
        b.y -= b.s * 2.2; const x = b.x + Math.sin(el * 2 + b.ph) * 12;
        ctx.strokeStyle = 'rgba(80,80,80,.5)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, b.y + 34); ctx.quadraticCurveTo(x + 6, b.y + 60, x, b.y + 90); ctx.stroke();
        ctx.fillStyle = b.c; ctx.beginPath(); ctx.ellipse(x, b.y, 24, 30, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,.35)'; ctx.beginPath(); ctx.ellipse(x - 8, b.y - 10, 6, 9, -0.5, 0, Math.PI * 2); ctx.fill();
      }
      for (const p of pieces) {
        p.vy += 0.35; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.fillStyle = p.c; ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
      }
      if (el < 5.5) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={ref} className="celebrate-canvas" aria-hidden="true" />;
}
