/* Neon Jumper — a tiny HTML5 arcade runner used as a PlaytestSwarm target.
 *
 * It contains THREE intentional, reproducible bugs (see README.md):
 *   1. Wall-clip softlock: ledge grab snaps the runner INTO the wall (wrong inset sign)
 *      and the climb is cancelled because the runner now overlaps the wall → stuck forever.
 *   2. Rapid jump TypeError: the jump-trail particle pool is exhausted by >3 jumps within
 *      ~0.5 s and `pool.pop()` returns undefined.
 *   3. Narrow-screen HUD overlap (style.css, max-width: 480px).
 *
 * MIT License — playtest-swarm contributors.
 */
(function () {
  'use strict';
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const GROUND_Y = 340;
  const GRAVITY = 1800;
  const SPEED = 260;
  const JUMP_V = 620;
  const LEDGE_INSET = 10; // BUG #1: should be -2 (keep the runner outside the wall)
  const GOAL_X = 2300;

  const walls = [
    { x: 520, y: GROUND_Y - 80, w: 28, h: 80 },
    { x: 980, y: GROUND_Y - 80, w: 28, h: 80 },
    { x: 1460, y: GROUND_Y - 80, w: 28, h: 80 },
    { x: 1900, y: GROUND_Y - 80, w: 28, h: 80 },
  ];

  const state = {
    scene: 'title',
    player: null,
    input: { left: false, right: false },
    nudgeUntil: { left: 0, right: 0 },
    score: 0,
    lives: 3,
    combo: 1,
    maxX: 0,
    camera: 0,
    last: 0,
    acc: 0,
    particles: [],
  };

  // Jump-trail particle pool. Particles return to the pool when they expire (500 ms).
  const pool = [];
  for (let i = 0; i < 6; i++) pool.push({ x: 0, y: 0, life: 0 });

  function newPlayer() {
    return { x: 80, y: GROUND_Y - 40, w: 26, h: 40, vx: 0, vy: 0, onGround: true, mode: 'run', ledge: null, climbTimer: 0 };
  }

  function overlaps(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }
  function overlapsWall(p) {
    return walls.some((w) => overlaps(p, w));
  }

  function spawnJumpTrail(p) {
    for (let i = 0; i < 2; i++) {
      const part = pool.pop(); // BUG #2: no guard when the pool is empty
      part.x = p.x + p.w / 2 + (i ? 6 : -6);
      part.y = p.y + p.h;
      part.life = 0.5;
      state.particles.push(part);
    }
  }

  function jump() {
    if (state.scene !== 'playing') return;
    const p = state.player;
    spawnJumpTrail(p); // trail is spawned for every jump press (jump buffering)
    if (p.onGround && p.mode === 'run') {
      p.vy = -JUMP_V;
      p.onGround = false;
      state.combo = Math.min(9, state.combo + 1);
    }
  }

  function start() {
    state.scene = 'playing';
    state.player = newPlayer();
    state.score = 0;
    state.combo = 1;
    state.maxX = 80;
    state.lives = 3;
    document.getElementById('title-card').hidden = true;
    document.getElementById('end-card').hidden = true;
  }

  function finish(title) {
    state.scene = 'won';
    document.getElementById('end-title').textContent = title;
    document.getElementById('end-card').hidden = false;
  }

  function update(dt, now) {
    if (state.scene !== 'playing') return;
    const p = state.player;

    for (const part of state.particles) part.life -= dt;
    for (let i = state.particles.length - 1; i >= 0; i--) {
      if (state.particles[i].life <= 0) pool.push(state.particles.splice(i, 1)[0]);
    }

    if (p.mode === 'ledge') {
      // Climb onto the wall top after a short grab animation.
      p.climbTimer -= dt;
      if (p.climbTimer <= 0 && p.ledge) {
        if (overlapsWall(p)) {
          // Runner is (wrongly) inside the wall: climbing would teleport through geometry,
          // so the climb is cancelled… and nothing ever releases the grab.
          p.climbTimer = 0;
        } else {
          p.y = p.ledge.y - p.h;
          p.x = p.ledge.x + 2;
          p.mode = 'run';
          p.onGround = true;
          p.ledge = null;
        }
      }
      return; // input ignored while grabbing
    }

    const right = state.input.right || now < state.nudgeUntil.right;
    const left = state.input.left || now < state.nudgeUntil.left;
    p.vx = (right ? SPEED : 0) - (left ? SPEED : 0);

    // Horizontal move + collision.
    p.x += p.vx * dt;
    for (const w of walls) {
      if (!overlaps(p, w)) continue;
      const pressingInto = p.vx > 0;
      const topNearLedge = p.y > w.y - 30 && p.y < w.y + 30;
      if (pressingInto && !p.onGround && topNearLedge) {
        // Ledge grab.
        p.mode = 'ledge';
        p.ledge = w;
        p.vx = 0;
        p.vy = 0;
        p.x = w.x - p.w + LEDGE_INSET;
        p.climbTimer = 0.25;
        return;
      }
      if (p.vx > 0) p.x = w.x - p.w;
      else if (p.vx < 0) p.x = w.x + w.w;
    }
    if (p.x < 0) p.x = 0;

    // Vertical move + collision.
    p.vy += GRAVITY * dt;
    p.y += p.vy * dt;
    p.onGround = false;
    if (p.y + p.h >= GROUND_Y) {
      p.y = GROUND_Y - p.h;
      p.vy = 0;
      p.onGround = true;
    }
    for (const w of walls) {
      if (overlaps(p, w) && p.vy >= 0 && p.y + p.h - p.vy * dt <= w.y + 1) {
        p.y = w.y - p.h;
        p.vy = 0;
        p.onGround = true;
      }
    }

    if (p.x > state.maxX) {
      state.score += Math.round((p.x - state.maxX) * state.combo);
      state.maxX = p.x;
    }
    if (p.x >= GOAL_X) finish('Beacon reached!');
  }

  function draw() {
    const p = state.player;
    const cam = p ? Math.max(0, Math.min(p.x - 240, GOAL_X + 200 - W)) : 0;
    state.camera = cam;
    ctx.fillStyle = '#0d0b1f';
    ctx.fillRect(0, 0, W, H);
    // Parallax grid.
    ctx.strokeStyle = '#1d1840';
    for (let gx = -(cam * 0.5) % 40; gx < W; gx += 40) {
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, GROUND_Y);
      ctx.stroke();
    }
    ctx.fillStyle = '#2c2754';
    ctx.fillRect(0, GROUND_Y, W, H - GROUND_Y);
    ctx.fillStyle = '#ff4fd8';
    for (const w of walls) ctx.fillRect(w.x - cam, w.y, w.w, w.h);
    ctx.fillStyle = '#ffe14f';
    ctx.fillRect(GOAL_X - cam, GROUND_Y - 120, 10, 120);
    for (const part of state.particles) {
      ctx.fillStyle = 'rgba(54,249,246,' + Math.max(0, part.life * 2).toFixed(2) + ')';
      ctx.fillRect(part.x - cam - 2, part.y - 2, 4, 4);
    }
    if (p) {
      ctx.fillStyle = p.mode === 'ledge' ? '#ffb347' : '#36f9f6';
      ctx.fillRect(p.x - cam, p.y, p.w, p.h);
    }
    document.getElementById('hud-distance').textContent = 'DIST ' + Math.round(state.maxX);
    document.getElementById('hud-score').textContent = 'SCORE ' + state.score;
    document.getElementById('hud-lives').textContent = '♥'.repeat(state.lives);
    document.getElementById('hud-combo').textContent = 'COMBO x' + state.combo;
  }

  const STEP = 1 / 60;
  function frame(ts) {
    if (!state.last) state.last = ts;
    state.acc += Math.min(0.25, (ts - state.last) / 1000);
    state.last = ts;
    while (state.acc >= STEP) {
      update(STEP, ts);
      state.acc -= STEP;
    }
    draw();
    requestAnimationFrame(frame);
  }

  // Input wiring.
  const KEYS_RIGHT = ['ArrowRight', 'd', 'D'];
  const KEYS_LEFT = ['ArrowLeft', 'a', 'A'];
  window.addEventListener('keydown', (e) => {
    if (KEYS_RIGHT.includes(e.key)) state.input.right = true;
    else if (KEYS_LEFT.includes(e.key)) state.input.left = true;
    else if (e.key === ' ' || e.key === 'ArrowUp' || e.key === 'w') {
      e.preventDefault();
      jump();
    } else if (e.key === 'Enter' && state.scene !== 'playing' && state.scene !== 'paused') start();
    else if (e.key === 'p' || e.key === 'P') togglePause();
  });
  window.addEventListener('keyup', (e) => {
    if (KEYS_RIGHT.includes(e.key)) state.input.right = false;
    if (KEYS_LEFT.includes(e.key)) state.input.left = false;
  });

  function togglePause() {
    if (state.scene === 'playing') state.scene = 'paused';
    else if (state.scene === 'paused') state.scene = 'playing';
    document.getElementById('btn-pause').textContent = state.scene === 'paused' ? '▶︎' : 'II';
  }

  document.getElementById('start-btn').addEventListener('click', start);
  document.getElementById('restart-btn').addEventListener('click', start);
  document.getElementById('btn-jump').addEventListener('click', jump);
  document.getElementById('btn-pause').addEventListener('click', togglePause);
  document.getElementById('btn-right').addEventListener('click', () => (state.nudgeUntil.right = performance.now() + 300));
  document.getElementById('btn-left').addEventListener('click', () => (state.nudgeUntil.left = performance.now() + 300));

  // Playtest Probe protocol: read-only telemetry for deterministic fault detection.
  window.__PLAYTEST_PROBE__ = function () {
    const p = state.player;
    return {
      scene: state.scene,
      idleScenes: ['title', 'paused', 'won'],
      progress: Math.round(state.maxX),
      x: p ? Math.round(p.x) : 0,
      y: p ? Math.round(p.y) : 0,
      mode: p ? p.mode : 'none',
      combo: state.combo,
    };
  };

  requestAnimationFrame(frame);
})();
