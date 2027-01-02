// Parametric surfaces in local object space. A fixed seed keeps the grain
// attached to each object and makes a scroll back retrace the same path.
async function sculptures(count, forms, signal) {
  const { sin, cos, pow, abs, sqrt, PI } = Math,
    tau = PI * 2;
  let seed = 2047;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const v = (...p) => new THREE.Vector3(...p);

  let parts = [];
  function surface(weight, fn, tone = 1, rows = 64, cols = 10) {
    parts.push({ weight, fn, tone, rows, cols });
  }
  async function finish(ax = 0, ay = 0, az = 0) {
    // A continuous skin occludes the back of the sculpture. Distribute
    // particles over triangles by area, including stretched folds and edges.
    const vertices = [],
      brightness = [],
      indices = [],
      areas = [];
    const xAxis = v(1, 0, 0),
      yAxis = v(0, 1, 0),
      zAxis = v(0, 0, 1);
    const spin = (p) => p.applyAxisAngle(xAxis, ax).applyAxisAngle(yAxis, ay).applyAxisAngle(zAxis, az);
    const sun = v(-0.5, 0.72, 0.65).normalize();
    let total = 0;
    function triangle(a, b, c) {
      const cross = vertices[b].clone().sub(vertices[a]).cross(vertices[c].clone().sub(vertices[a]));
      indices.push(a, b, c);
      total += cross.length();
      areas.push(total);
    }
    for (const { weight, fn, tone, rows, cols } of parts) {
      const start = vertices.length,
        begin = areas.length,
        base = total;
      for (let i = 0; i <= rows; i++) {
        if (i && (i * (cols + 1)) % 4000 < cols + 1)
          await new Promise((resolve) => setTimeout(resolve, 0));
        if (signal.aborted) return;
        for (let j = 0; j <= cols; j++) {
          const u = i / rows,
            w = j / cols,
            p = fn(u, w);
          const du = fn(Math.min(1, u + 0.0002), w).sub(fn(Math.max(0, u - 0.0002), w));
          const dv = fn(u, Math.min(1, w + 0.0002)).sub(fn(u, Math.max(0, w - 0.0002)));
          const normal = spin(du.cross(dv).normalize());
          if (normal.z < 0) normal.negate();
          vertices.push(spin(p));
          brightness.push(
            (0.56 + 0.47 * normal.dot(sun) + p.z * 0.34) *
              (typeof tone === "function" ? tone(u, w) : tone),
          );
          if (i && j) {
            const d = start + i * (cols + 1) + j;
            triangle(d - cols - 2, d - 1, d);
            triangle(d - cols - 2, d, d - cols - 1);
          }
        }
      }
      const factor = weight / (total - base);
      for (let i = begin; i < areas.length; i++) areas[i] = base + (areas[i] - base) * factor;
      total = base + weight;
    }
    const skin = new THREE.BufferGeometry().setFromPoints(vertices);
    skin.setAttribute("shade", new THREE.BufferAttribute(Float32Array.from(brightness), 1));
    skin.setIndex(indices);
    const order = Array.from({ length: 180 }, () => []);
    const coords = new Float32Array(count * 3),
      light = new Float32Array(count);
    let tri = 0;
    const point = v();
    for (let i = 0; i < count; i++) {
      if (i % 12000 === 11999) await new Promise((resolve) => setTimeout(resolve, 0));
      const target = (total * (i + random())) / count;
      while (tri < areas.length - 1 && areas[tri] <= target) tri++;
      const a = indices[tri * 3],
        b = indices[tri * 3 + 1],
        c = indices[tri * 3 + 2];
      const r = sqrt(random()),
        q = r * random();
      point
        .copy(vertices[a])
        .multiplyScalar(1 - r)
        .addScaledVector(vertices[b], q)
        .addScaledVector(vertices[c], r - q);
      point.toArray(coords, i * 3);
      light[i] =
        brightness[a] * (1 - r) + brightness[b] * q + brightness[c] * (r - q) + (random() - 0.5) * 0.24;
      order[Math.min(179, Math.floor(((Math.atan2(point.y, point.x) + PI) * 180) / tau))].push(i);
    }
    // Matching angular sectors gives the transitions a winding motion.
    let j = 0;
    const xyz = new Float32Array(coords.length),
      shade = new Float32Array(count);
    for (const bucket of order)
      for (const i of bucket) {
        xyz[j * 3] = coords[i * 3];
        xyz[j * 3 + 1] = coords[i * 3 + 1];
        xyz[j * 3 + 2] = coords[i * 3 + 2];
        shade[j++] = light[i];
      }
    forms.push({
      skin,
      position: new THREE.BufferAttribute(xyz, 3),
      light: new THREE.BufferAttribute(shade, 1),
    });
    parts = [];
  }
  function tube(weight, points, radius, tone = 1) {
    const curve = new THREE.CatmullRomCurve3(points.map((p) => v(...p)));
    const n = points.length > 100 ? 600 : 160,
      frames = curve.computeFrenetFrames(n, false);
    const rings = curve.getSpacedPoints(n);
    surface(
      weight,
      (u, w) => {
        const t = Math.min(n - 0.00001, u * n),
          i = Math.floor(t),
          a = t - i;
        return rings[i]
          .clone()
          .lerp(rings[i + 1], a)
          .addScaledVector(
            frames.normals[i]
              .clone()
              .lerp(frames.normals[i + 1], a)
              .normalize(),
            radius * cos(w * tau),
          )
          .addScaledVector(
            frames.binormals[i]
              .clone()
              .lerp(frames.binormals[i + 1], a)
              .normalize(),
            radius * sin(w * tau),
          );
      },
      tone,
      n,
      14,
    );
  }
  const path = document.querySelector("#home .art path");
  const length = path.getTotalLength();
  const stroke = Array.from({ length: 380 }, (_, i) => {
    const p = path.getPointAtLength((length * i) / 379);
    return [(p.x - 176) / 373, (50 - p.y) / 373, 0];
  });
  tube(1, stroke, 0.014);
  // Rounded caps where the pen reverses at a tight corner.
  const caps = [stroke[0], stroke.at(-1)];
  for (let i = 1; i < stroke.length - 1; i++) {
    const a = v(...stroke[i - 1]).sub(v(...stroke[i]));
    const b = v(...stroke[i + 1]).sub(v(...stroke[i]));
    if (a.dot(b) > -0.75 * a.length() * b.length()) caps.push(stroke[i]);
  }
  for (const p of caps)
    surface(0.009, (u, w) =>
      v(...p).add(
        v(0.014 * cos(u * tau) * sin(w * PI), 0.014 * sin(u * tau) * sin(w * PI), 0.014 * cos(w * PI)),
      ),
    );
  await finish();

  // One continuous oval. A narrow longitudinal groove divides the two
  // lobes, with shallower branching grooves across the cortex.
  function brain(u, w, shade = false) {
    const a = tau * u,
      b = PI * (w - 0.5);
    const x = cos(a) * cos(b),
      y = sin(b),
      z = sin(a) * cos(b);
    const mid = x + 0.013 * sin(6 * y);
    const cleft = Math.exp(-mid * mid * 285);
    const wave =
      sin(10 * x + 2 * sin(6 * y + 2 * z)) +
      sin(14 * y + 1.95 * cos(7 * z + x)) +
      sin(9 * z + 3 * sin(5 * x + 3 * y)) * 0.64;
    const fold = Math.exp(-3.6 * wave * wave);
    if (shade) return (1 - 0.65 * fold) * (1 - 0.85 * cleft);
    const scale = 1 - 0.071 * fold - 0.125 * cleft;
    return v(
      0.372 * x * scale * (1 + 0.065 * y),
      0.424 * y * (1 - 0.052 * fold - 0.047 * cleft),
      0.282 * z * scale,
    );
  }
  surface(1, brain, (u, w) => brain(u, w, true), 220, 146);
  for (const [x, y] of [
    [-0.112, -0.083],
    [0.12, 0.014],
  ])
    surface(
      0.24,
      (u, w) =>
        v(
          x + 0.014 * cos(u * tau) * sin(w * PI),
          y + 0.014 * sin(u * tau) * sin(w * PI),
          0.167 + 0.014 * cos(w * PI),
        ),
      0.12,
      24,
      12,
    );
  await finish(0.19, -0.22, -0.27);

  // Machined clock case, two bezels, sixty engraved indices and raised hands.
  function ring(weight, r, y, thickness, tone = 1) {
    surface(
      weight,
      (u, w) =>
        v(
          (r + thickness * cos(tau * w)) * cos(tau * u),
          (r + thickness * cos(tau * w)) * sin(tau * u),
          y + thickness * sin(tau * w),
        ),
      tone,
      140,
      14,
    );
  }
  surface(26, (u, w) => v(0.417 * cos(u * tau), 0.417 * sin(u * tau), 0.16 * w - 0.08), 0.64);
  ring(15, 0.395, 0.078, 0.024);
  ring(6, 0.407, -0.08, 0.011);
  // A recessed face closes the back of the case behind the indices.
  surface(
    8,
    (u, w) => v(0.416 * sqrt(w) * cos(tau * u), 0.416 * sqrt(w) * sin(tau * u), 0.079),
    1.48,
    144,
    12,
  );
  for (let i = 0; i < 60; i++) {
    const a = (i * tau) / 60,
      major = i % 5 === 0;
    surface(
      major ? 0.55 : 0.095,
      (u, w) => {
        const r = 0.339 - u * (major ? 0.053 : 0.02),
          d = (w - 0.5) * (major ? 0.015 : 0.006);
        return v(r * sin(a) + d * cos(a), r * cos(a) - d * sin(a), 0.085);
      },
      0.35,
      1,
      1,
    );
  }
  const hub = [0, 0, 0.104];
  tube(5, [hub, [-0.103, -0.178, 0.104]], 0.013, 0.4);
  tube(6, [hub, [0, 0.267, 0.104]], 0.009, 0.5);
  surface(
    2,
    (u, w) =>
      v(
        0.029 * cos(u * tau) * sin(w * PI),
        0.029 * sin(u * tau) * sin(w * PI),
        0.11 + 0.027 * cos(w * PI),
      ),
    1.1,
  );
  await finish(-0.16, -0.29, 0.015);

  surface(4, (u, w) => v(0.64 * (u - 0.5), -0.39, 0.26 * (w - 0.5)), 0.48);
  surface(3, (u, w) => v(0.575 * (u - 0.5), 0.188, 0.26 * (w - 0.5)), 0.33);
  // Gusseted shopping bag. The handles rise from two separate faces.
  for (const side of [-1, 1]) {
    surface(
      30,
      (u, w) =>
        v(
          (u - 0.5) * (0.64 - 0.065 * w),
          w * 0.58 - 0.39,
          side * (0.13 + 0.018 * sin(PI * w) * sin(PI * u)),
        ),
      (u, w) => 1.06 + 0.2 * cos(PI * u),
    );
    surface(
      14,
      (u, w) =>
        v(
          side * (0.32 - 0.0325 * w - 0.052 * w * (1 - abs(2 * u - 1))),
          w * 0.58 - 0.39,
          (u - 0.5) * 0.26,
        ),
      0.6,
    );
    tube(
      6,
      [
        [-0.149, 0.13, 0.13 * side],
        [-0.144, 0.295, 0.13 * side],
        [0, 0.413, 0.13 * side],
        [0.144, 0.295, 0.13 * side],
        [0.149, 0.13, 0.13 * side],
      ],
      0.012,
      0.6,
    );
  }
  tube(
    4,
    [
      [-0.112, -0.083, 0.167],
      [-0.041, -0.155, 0.167],
      [0.12, 0.014, 0.167],
    ],
    0.014,
    0.12,
  );
  for (const [x, y] of [
    [-0.112, -0.083],
    [0.12, 0.014],
  ])
    surface(
      0.24,
      (u, w) =>
        v(
          x + 0.014 * cos(u * tau) * sin(w * PI),
          y + 0.014 * sin(u * tau) * sin(w * PI),
          0.167 + 0.014 * cos(w * PI),
        ),
      0.12,
      24,
      12,
    );
  await finish(0.19, -0.48, 0.036);

  // Turned plug body, stepped strain relief, cable and two flat contacts.
  tube(
    24,
    [
      [-0.45, -0.24, 0],
      [-0.25, -0.34, 0.04],
      [0.03, -0.26, 0.1],
      [-0.23, 0.02, 0.05],
      [-0.18, 0.11, 0],
      [-0.09, 0.11, 0],
    ],
    0.028,
    0.85,
  );
  function cylinder(weight, x, r, len, tone) {
    surface(weight, (u, w) => v(x + len * w, 0.11 + r * cos(u * tau), r * sin(u * tau)), tone);
  }
  cylinder(4, -0.141, 0.046, 0.137, 0.6);
  cylinder(23, -0.02, 0.153, 0.258, 1.04);
  for (let i = 0; i < 6; i++) cylinder(1.6, -0.14 + i * 0.021, 0.049 + i * 0.007, 0.022, 0.58);
  for (let i = 0; i < 3; i++) cylinder(1.8, 0.012 + i * 0.031, 0.156, 0.014, 0.62);
  cylinder(4, 0.209, 0.162, 0.028, 0.74);
  for (const x of [-0.02, 0.237])
    surface(
      8,
      (u, w) => v(x, 0.11 + 0.162 * sqrt(w) * sin(u * tau), 0.162 * sqrt(w) * cos(u * tau)),
      1.09,
    );
  // Six closed faces per blade, all sharing the same extents.
  for (const side of [-1, 1]) {
    const x0 = 0.232,
      x1 = 0.426,
      cy = 0.11 + side * 0.074,
      dy = 0.014,
      dz = 0.044;
    const x = (u) => x0 + (x1 - x0) * u,
      y = (u) => cy + dy * (2 * u - 1),
      z = (u) => dz * (2 * u - 1);
    for (const face of [0, 1]) {
      surface(4, (u, w) => v(x(u), y(face), z(w)), 1.5, 2, 2);
      surface(2, (u, w) => v(x(u), y(w), z(face)), 0.96, 2, 2);
      surface(0.6, (u, w) => v(x(face), y(u), z(w)), 1.06, 2, 2);
    }
  }
  await finish(-0.51, -0.56, 0.3);
}
