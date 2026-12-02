// Canvas fireworks for when an organization becomes a partner, ported from
// Engage's Fireworks.jsx. One fixed, pointer-transparent canvas covers the
// page; launch(x, y, floor) sends up a volley from `floor` that bursts around
// (x, y), all in viewport pixels.

// Saturated colors read on the light page; partner green leads.
const COLORS = ['#1d9e75', '#14b8a6', '#f5b700', '#e07a1f', '#e5484d', '#3e63dd', '#d6409f'];
const GRAVITY = 0.045;
const pick = list => list[Math.floor(Math.random() * list.length)];

function makeBurst(x, y, color) {
  const sparks = [];
  const count = 60 + Math.floor(Math.random() * 24);
  const power = 3.2 + Math.random() * 1.4;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + Math.random() * 0.2;
    const speed = power * (0.55 + Math.random() * 0.45);
    sparks.push({
      x, y, px: x, py: y,
      vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      life: 1, decay: 0.012 + Math.random() * 0.012,
      color: Math.random() < 0.15 ? '#f5b700' : color,
    });
  }
  return sparks;
}

export function createFireworks() {
  const canvas = document.createElement('canvas');
  canvas.className = 'fireworks';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.append(canvas);
  let rockets = [];
  let sparks = [];
  let frame = 0;

  const step = () => {
    const ctx = canvas.getContext('2d');
    const ratio = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = canvas;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';

    rockets = rockets.filter(rocket => {
      rocket.px = rocket.x; rocket.py = rocket.y;
      rocket.t = Math.min(1, rocket.t + rocket.speed);
      const ease = 1 - (1 - rocket.t) ** 3;
      rocket.x = rocket.sx + (rocket.tx - rocket.sx) * ease;
      rocket.y = rocket.sy + (rocket.ty - rocket.sy) * ease;
      ctx.strokeStyle = 'rgba(224, 122, 31, 0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(rocket.px, rocket.py + 6); ctx.lineTo(rocket.x, rocket.y); ctx.stroke();
      if (rocket.t >= 1) { sparks.push(...makeBurst(rocket.x, rocket.y, rocket.color)); return false; }
      return true;
    });

    sparks = sparks.filter(spark => {
      spark.px = spark.x; spark.py = spark.y;
      spark.vx *= 0.985; spark.vy = spark.vy * 0.985 + GRAVITY;
      spark.x += spark.vx; spark.y += spark.vy;
      spark.life -= spark.decay;
      if (spark.life <= 0) return false;
      ctx.globalAlpha = Math.min(1, spark.life * 1.4);
      ctx.strokeStyle = spark.color;
      ctx.lineWidth = 1.5 + spark.life * 2;
      ctx.beginPath(); ctx.moveTo(spark.px, spark.py); ctx.lineTo(spark.x, spark.y); ctx.stroke();
      return true;
    });
    ctx.globalAlpha = 1;

    if (rockets.length || sparks.length) frame = requestAnimationFrame(step);
    else { frame = 0; ctx.clearRect(0, 0, w, h); }
  };

  return {
    launch(x, y, floor = window.innerHeight) {
      const w = window.innerWidth;
      // The first shell bursts right over the state; the rest fan out around it.
      const shells = [[x, y - 40], [x - 90, y - 80], [x + 95, y - 70], [x - 30, y - 130], [x + 45, y - 115]];
      shells.forEach(([tx, ty], i) => setTimeout(() => {
        const sx = tx + (Math.random() - 0.5) * 40;
        const sy = floor + 10;
        rockets.push({
          sx, sy, x: sx, y: sy, px: sx, py: sy,
          tx: Math.max(20, Math.min(w - 20, tx)), ty: Math.max(24, ty),
          t: 0, speed: 0.022 + Math.random() * 0.008, color: i === 0 ? '#1d9e75' : pick(COLORS),
        });
        if (!frame) frame = requestAnimationFrame(step);
      }, i * 260));
    },
  };
}
