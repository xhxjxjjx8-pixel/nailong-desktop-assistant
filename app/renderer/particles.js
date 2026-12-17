// 粒子球：科幻界面核心。状态 idle/listening/thinking/speaking 改变转速和膨胀。
(function () {
  var canvas, ctx, points = [], angle = 0, state = 'idle', energy = 0;
  var N = 900;
  function init() {
    canvas = document.getElementById('orb');
    ctx = canvas.getContext('2d');
    for (var i = 0; i < N; i++) {
      var y = 1 - (i / (N - 1)) * 2;
      var r = Math.sqrt(Math.max(0, 1 - y * y));
      var theta = i * 2.399963; // 黄金角，均匀分布
      points.push({ x: Math.cos(theta) * r, y: y, z: Math.sin(theta) * r });
    }
    requestAnimationFrame(draw);
  }
  function draw() {
    var w = canvas.width, h = canvas.height, cx = w / 2, cy = h / 2;
    ctx.clearRect(0, 0, w, h);
    var speed = state === 'thinking' ? 0.02 : state === 'speaking' ? 0.012 : state === 'listening' ? 0.008 : 0.004;
    angle += speed;
    energy += ((state === 'speaking' || state === 'listening' ? 1 : 0) - energy) * 0.05;
    var base = 150 + Math.sin(Date.now() / 700) * 5 + energy * 20;
    // 核心辉光，让粒子球有体积感而不是一层点
    var glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, base * 1.25);
    glow.addColorStop(0, 'rgba(90,210,255,' + (0.16 + energy * 0.12) + ')');
    glow.addColorStop(0.55, 'rgba(70,110,255,0.07)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(cx, cy, base * 1.25, 0, Math.PI * 2); ctx.fill();
    var cosA = Math.cos(angle), sinA = Math.sin(angle);
    var tilt = 0.42, cosT = Math.cos(tilt), sinT = Math.sin(tilt);
    var drawn = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var x = p.x * cosA - p.z * sinA;
      var z = p.x * sinA + p.z * cosA;
      var y = p.y * cosT - z * sinT;
      z = p.y * sinT + z * cosT;
      var scale = 320 / (320 + z * base);
      drawn.push({ sx: cx + x * base * scale, sy: cy + y * base * scale, z: z, scale: scale });
    }
    drawn.sort(function (a, b) { return a.z - b.z; });
    for (var j = 0; j < drawn.length; j++) {
      var d = drawn[j];
      var depth = (d.z + 1) / 2; // 0 后 1 前
      var hue = 195 + depth * 70;
      ctx.fillStyle = 'hsla(' + hue + ',100%,' + (50 + depth * 36) + '%,' + (0.45 + depth * 0.55) + ')';
      ctx.beginPath();
      ctx.arc(d.sx, d.sy, (0.85 + depth * 2.15) * d.scale, 0, Math.PI * 2);
      ctx.fill();
    }
    // 外圈光环
    ctx.strokeStyle = 'rgba(90,200,255,' + (0.25 + energy * 0.4) + ')';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, base * 1.34, base * 0.41, -0.35, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(150,120,255,' + (0.13 + energy * 0.22) + ')';
    ctx.beginPath();
    ctx.ellipse(cx, cy, base * 1.22, base * 0.52, 0.5, 0, Math.PI * 2);
    ctx.stroke();
    requestAnimationFrame(draw);
  }
  window.Orb = {
    init: init,
    setState: function (s) {
      state = s;
      var el = document.getElementById('state');
      if (el) el.textContent = { idle: '待机', listening: '在听…', thinking: '思考中…', speaking: '说话中' }[s] || s;
    }
  };
})();
