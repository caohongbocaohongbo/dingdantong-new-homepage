(() => {
  'use strict';

  // 原生 WebGL 复现液态色散拖尾，不加载渲染库，不截取或重绘页面内容。
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const LIFE = 1600;
  const MAX_PIXELS = 1152000;
  let canvas, renderer, frame = 0, failed = false, dirtySize = true;
  let point = null, previous = null, lastMove = 0, lastFrame = 0, lastScroll = -Infinity;
  let frameInterval = 1000 / 60, slowFrames = 0;
  const allowed = () => finePointer.matches && !reducedMotion.matches && !document.hidden;

  const vertex = `
    attribute vec2 a_position;
    varying vec2 v_uv;
    void main() {
      v_uv = a_position * .5 + .5;
      gl_Position = vec4(a_position, 0., 1.);
    }
  `;
  const simulation = `
    precision highp float;
    varying vec2 v_uv;
    uniform sampler2D u_field;
    uniform vec2 u_size;
    uniform vec2 u_from;
    uniform vec2 u_to;
    uniform vec2 u_force;
    uniform float u_radius;
    uniform float u_step;

    // RG 保存流速，BA 保存两种消散速度的水痕；普通 8 位纹理即可运行。
    void main() {
      vec2 texel = 1. / u_size;
      vec4 center = texture2D(u_field, v_uv);
      vec4 blurred = center * .4;
      blurred += texture2D(u_field, v_uv + vec2(2., 0.) * texel) * .15;
      blurred += texture2D(u_field, v_uv - vec2(2., 0.) * texel) * .15;
      blurred += texture2D(u_field, v_uv + vec2(0., 2.) * texel) * .15;
      blurred += texture2D(u_field, v_uv - vec2(0., 2.) * texel) * .15;
      vec2 velocity = (blurred.rg - vec2(128. / 255.)) * 2.;
      vec2 p = v_uv * u_size;
      vec2 q = p * .035 + velocity * 3.;
      vec2 eddy = vec2(
        cos(q.y * 1.9 + sin(q.x * 1.3)),
        -cos(q.x * 1.3 + sin(q.y * 1.9))
      );
      vec2 travel = velocity * 8. + eddy * (blurred.b + blurred.a) * .75;
      vec4 data = texture2D(u_field, v_uv - travel * texel * u_step);
      vec2 flow = (data.rg - vec2(128. / 255.)) * pow(.96, u_step);
      // 用线段连接两帧坐标，快速划动也不会产生断开的圆点。
      vec2 segment = u_to - u_from;
      float along = clamp(dot(p - u_from, segment) / max(dot(segment, segment), .001), 0., 1.);
      float distanceToStroke = length(p - u_from - segment * along);
      float ink = (1. - smoothstep(0., max(u_radius, .01), distanceToStroke)) * step(.01, u_radius);
      flow += u_force * ink;
      vec2 density = max(vec2(0.), data.ba * pow(vec2(.95, .80), vec2(u_step)) - .004 * u_step);
      density = min(vec2(1.), density + ink * vec2(.8, 1.));
      gl_FragColor = vec4(clamp(flow + vec2(128. / 255.), 0., 1.), density);
    }
  `;
  const display = `
    precision highp float;
    varying vec2 v_uv;
    uniform sampler2D u_field;
    uniform vec2 u_size;
    uniform float u_fade;
    void main() {
      vec4 data = texture2D(u_field, v_uv);
      float density = (data.b + data.a) * .5;
      vec2 flow = (data.rg - vec2(128. / 255.)) * density * 2.;
      float energy = length(flow);
      vec2 texel = 1. / u_size;
      vec2 slope = vec2(
        texture2D(u_field, v_uv + vec2(texel.x, 0.)).b - texture2D(u_field, v_uv - vec2(texel.x, 0.)).b,
        texture2D(u_field, v_uv + vec2(0., texel.y)).b - texture2D(u_field, v_uv - vec2(0., texel.y)).b
      );
      // 相位随局部流速变化，形成蓝青、淡紫与暖金交替的薄膜折射纹。
      float phase = (flow.x + flow.y) * 38. + dot(slope, vec2(2., -3.));
      vec3 spectrum = sin(phase + vec3(.15, 1.2, 2.25));
      vec3 color = clamp(vec3(.93, .96, 1.) + spectrum * .30, 0., 1.);
      float ridge = smoothstep(.02, .18, length(slope));
      float alpha = smoothstep(.006, .15, energy) * .46 + ridge * density * .16;
      gl_FragColor = vec4(color, min(.57, alpha) * u_fade);
    }
  `;

  function createRenderer() {
    const gl = canvas.getContext('webgl', {
      alpha: true, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power'
    });
    if (!gl) throw new Error('WebGL unavailable');
    const parallelCompile = gl.getExtension('KHR_parallel_shader_compile');
    const programs = [], targets = [];
    let buffer, width = 0, height = 0, read, write;

    function shader(type, source) {
      const result = gl.createShader(type);
      gl.shaderSource(result, source);
      gl.compileShader(result);
      return result;
    }
    function program(source, names) {
      const result = gl.createProgram();
      programs.push(result);
      const vs = shader(gl.VERTEX_SHADER, vertex);
      let fs;
      try { fs = shader(gl.FRAGMENT_SHADER, source); }
      catch (error) { gl.deleteShader(vs); throw error; }
      gl.attachShader(result, vs);
      gl.attachShader(result, fs);
      gl.linkProgram(result);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return { value: result, names, ready: false };
    }
    function prepare(p) {
      if (p.ready) return true;
      // 支持并行编译的浏览器先返回页面，在后续帧检查完成状态，避免同步等待着色器。
      if (parallelCompile && !gl.getProgramParameter(p.value, parallelCompile.COMPLETION_STATUS_KHR)) return false;
      if (!gl.getProgramParameter(p.value, gl.LINK_STATUS)) throw new Error('Cursor program unavailable');
      p.position = gl.getAttribLocation(p.value, 'a_position');
      p.names.forEach(name => { p[name] = gl.getUniformLocation(p.value, name); });
      p.ready = true;
      return true;
    }
    function bind(p) {
      gl.useProgram(p.value);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(p.position);
      gl.vertexAttribPointer(p.position, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(p.u_field, 0);
      gl.uniform2f(p.u_size, width, height);
    }
    function releaseTargets() {
      targets.forEach(target => { gl.deleteTexture(target.texture); gl.deleteFramebuffer(target.fbo); });
      targets.length = 0;
    }
    function dispose() {
      releaseTargets();
      programs.forEach(p => gl.deleteProgram(p));
      if (buffer) gl.deleteBuffer(buffer);
    }
    function target() {
      const texture = gl.createTexture(), fbo = gl.createFramebuffer();
      const result = { texture, fbo };
      targets.push(result);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      // RGBA/UNSIGNED_BYTE 是 WebGL 基础可渲染格式，避免初始化时同步等待 GPU 状态查询。
      return result;
    }
    function clear() {
      gl.clearColor(128 / 255, 128 / 255, 0, 0);
      targets.forEach(t => { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.clear(gl.COLOR_BUFFER_BIT); });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    try {
      const sim = program(simulation, ['u_field', 'u_size', 'u_from', 'u_to', 'u_force', 'u_radius', 'u_step']);
      const view = program(display, ['u_field', 'u_size', 'u_fade']);
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      return {
        clear, dispose,
        ready: () => prepare(sim) && prepare(view),
        resize(w, h) {
          // 不随 Retina 倍数放大；4K 屏也有固定像素预算。
          const scale = Math.min(1, 1600 / w, 1200 / h, Math.sqrt(MAX_PIXELS / (w * h)));
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          width = Math.max(2, Math.round(canvas.width / 4));
          height = Math.max(2, Math.round(canvas.height / 4));
          releaseTargets();
          read = target();
          write = target();
          clear();
        },
        draw(from, to, elapsed, fade) {
          const sx = width / innerWidth, sy = height / innerHeight;
          const dx = to.x - from.x, dy = from.y - to.y;
          const speed = Math.hypot(dx, dy) * (1000 / 60) / elapsed;
          bind(sim);
          gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
          gl.viewport(0, 0, width, height);
          gl.bindTexture(gl.TEXTURE_2D, read.texture);
          gl.uniform2f(sim.u_from, from.x * sx, (innerHeight - from.y) * sy);
          gl.uniform2f(sim.u_to, to.x * sx, (innerHeight - to.y) * sy);
          const force = Math.min(1, 80 / Math.max(1, Math.hypot(dx, dy)));
          gl.uniform2f(sim.u_force, dx * sx * .018 * force, dy * sy * .018 * force);
          gl.uniform1f(sim.u_radius, speed > .15 ? Math.min(72, 5 + speed * 1.1) * sy : 0);
          gl.uniform1f(sim.u_step, Math.min(2.5, elapsed / (1000 / 60)));
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          [read, write] = [write, read];
          bind(view);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, canvas.width, canvas.height);
          gl.bindTexture(gl.TEXTURE_2D, read.texture);
          gl.uniform1f(view.u_fade, fade);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
      };
    } catch (error) { dispose(); throw error; }
  }

  function stop() {
    const wasVisible = canvas && !canvas.hidden;
    cancelAnimationFrame(frame);
    frame = 0;
    lastFrame = 0;
    frameInterval = 1000 / 60;
    slowFrames = 0;
    previous = point = null;
    if (canvas) canvas.hidden = true;
    if (wasVisible) renderer?.clear();
  }
  function init() {
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'cursor-fluid';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.hidden = true;
      document.body.append(canvas);
      canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        stop();
        renderer?.dispose();
        renderer = null;
        failed = true;
      });
      canvas.addEventListener('webglcontextrestored', () => { failed = false; dirtySize = true; });
    }
    if (!renderer) renderer = createRenderer();
    if (!renderer.ready()) return false;
    if (dirtySize) {
      renderer.resize(innerWidth, innerHeight);
      dirtySize = false;
      previous = point;
    }
    return true;
  }
  function tick(now) {
    frame = 0;
    const idle = now - lastMove;
    if (!allowed() || !point || idle >= LIFE) { stop(); return; }
    const elapsed = lastFrame ? now - lastFrame : 1000 / 60;
    if (lastFrame && elapsed < frameInterval - 1) { frame = requestAnimationFrame(tick); return; }
    try {
      if (!init()) { frame = requestAnimationFrame(tick); return; }
      canvas.hidden = false;
      renderer.draw(previous || point, point, Math.min(50, elapsed), 1 - Math.max(0, (idle - 900) / (LIFE - 900)));
      previous = point;
      // 持续掉帧时降到 30fps；静止、离开页面和切换到后台均停止循环。
      if (lastFrame && elapsed > 24 && frameInterval < 30) {
        if (++slowFrames >= 12) frameInterval = 1000 / 30;
      } else slowFrames = Math.max(0, slowFrames - 1);
      lastFrame = now;
      frame = requestAnimationFrame(tick);
    } catch {
      stop();
      renderer?.dispose();
      renderer = null;
      canvas?.remove();
      canvas = null;
      failed = true;
    }
  }

  window.addEventListener('pointermove', event => {
    if (!allowed() || failed || event.pointerType !== 'mouse' || event.buttons) return;
    if (performance.now() - lastScroll < 120) return;
    if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) < .3) return;
    point = { x: event.clientX, y: event.clientY };
    lastMove = performance.now();
    if (!frame) frame = requestAnimationFrame(tick);
  }, { passive: true });
  // 拖拽、文字选择与弹窗操作时清空水痕，让操作目标保持清晰。
  window.addEventListener('pointerdown', stop, { passive: true });
  document.documentElement.addEventListener('pointerleave', stop, { passive: true });
  window.addEventListener('blur', stop);
  window.addEventListener('pagehide', stop);
  window.addEventListener('resize', () => { stop(); dirtySize = true; }, { passive: true });
  window.addEventListener('scroll', () => {
    lastScroll = performance.now();
    if (frame || point) stop();
  }, { passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  finePointer.addEventListener('change', stop);
  reducedMotion.addEventListener('change', stop);
})();
