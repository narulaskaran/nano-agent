const sections = Array.from(document.querySelectorAll("section"));
const links = document.querySelectorAll("nav a");
const step = document.querySelector("#step");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

function updateNavigation() {
  const middle = innerHeight / 2;
  const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
  const index = atEnd
    ? sections.length - 1
    : sections.findLastIndex((section) => section.getBoundingClientRect().top <= middle);
  links.forEach((link, i) => {
    if (i === index) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
  const next = links[index + 1] || links[0];
  if (step.hash !== next.hash) {
    step.href = next.hash;
    step.ariaLabel = next === links[0] ? "Back to top" : "Next section: " + next.ariaLabel;
  }
  document.body.classList.toggle("in", scrollY > innerHeight * 0.4);
}
addEventListener("scroll", updateNavigation, { passive: true });
addEventListener("resize", updateNavigation);
updateNavigation();

const providers = document.querySelector(".providers");
const caption = document.querySelector("#provider");
function showProvider() {
  const link = providers.querySelector("a:hover") || providers.querySelector("a:focus-visible");
  caption.textContent = link?.ariaLabel || "";
}
for (const event of ["pointerover", "pointerleave", "focusin", "focusout"])
  providers.addEventListener(event, () => requestAnimationFrame(showProvider));

function startScene(signal) {
  const canvas = document.querySelector("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: false });
  if (!gl) return;
  const renderer = new THREE.WebGLRenderer({ canvas, context: gl, alpha: true });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 20);
  camera.position.z = 0.5 / Math.tan((14 * Math.PI) / 180);
  const count = innerWidth < 700 ? 30000 : 64000;
  const forms = [];
  const generation = sculptures(count, forms, signal);
  generation.catch((error) => {
    console.error(error);
    if (!signal.aborted) session.abort();
  });
  const geometry = new THREE.BufferGeometry();
  const uniforms = {
    phase: { value: 0 },
    size: { value: 1 },
    time: { value: 0 },
    intro: { value: 0 },
    word: { value: 1 },
  };
  const material = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: true,
    vertexShader: `
 attribute vec3 destination;
 attribute float shade, targetShade;
 uniform float phase,size,time,intro,word;
 varying vec3 ink;
 varying float alpha;
 float hash(float n){return fract(sin(n)*43758.5453);}
 void main(){
 float id=float(gl_VertexID)+1.;
 vec3 seed=vec3(hash(id*.72),hash(id*.13),hash(id*.51));
 float p=smoothstep(.0,.79,phase-seed.x*.21);
 float flight=4.*p*(1.-p);
 vec3 pos=mix(position,destination,p);
 float trail=smoothstep(.0,.34,intro-(position.x+.5)*.65);
 float drift=flight+(1.-trail);
 float twist=flight*(1.6*pos.y+.5*seed.x+.3);
 pos.xy=mat2(cos(twist),sin(twist),-sin(twist),cos(twist))*pos.xy;
 pos+=(seed-.5)*vec3(.24,.18-.105*word,.35)*drift;
 pos.y+=sin(seed.y*6.28+time)*.065*flight;
 pos*=1.+.0012*sin(time*1.3+seed.z);
 vec4 mv=modelViewMatrix*vec4(pos,1.);
 gl_Position=projectionMatrix*mv;
 gl_PointSize=size*(.84+seed.y*.32)*2./-mv.z*(1.-.27*drift);
 float light=clamp(mix(shade,targetShade,p),.0,1.);
 vec3 dark=mix(vec3(.085,.035,.14),vec3(.59,.06,.07),word);
 vec3 bright=mix(vec3(.82,.43,.91),vec3(.98,.19,.15),word);
 ink=mix(dark,bright,pow(light,1.6));
 alpha=(1.-.52*flight)*smoothstep(.0,.2,intro);
 }`,
    fragmentShader: `
 varying vec3 ink;
 varying float alpha;
 void main(){
 float r=length(gl_PointCoord-.5);
 if(r>.465)discard;
 gl_FragColor=vec4(ink,(1.-smoothstep(.31,.54,r))*alpha);
 }`,
  });
  const skinMaterial = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms,
    transparent: true,
    vertexShader: `
     attribute float shade;
     varying float value;
     void main(){
       value=shade;
       vec4 p=modelViewMatrix*vec4(position,1.);
       p.z-=.003;
       gl_Position=projectionMatrix*p;
     }`,
    fragmentShader: `
     uniform float word,phase,intro;
     varying float value;
     void main(){
       float opacity=smoothstep(.72,1.,abs(phase*2.-1.))*smoothstep(.84,1.,intro);
       vec3 dark=mix(vec3(.085,.035,.14),vec3(.59,.06,.07),word);
       vec3 bright=mix(vec3(.82,.43,.91),vec3(.98,.19,.15),word);
       gl_FragColor=vec4(mix(dark,bright,pow(clamp(value,0.,1.),1.6)),opacity);
     }`,
  });
  const shell = new THREE.Mesh(geometry, skinMaterial);
  shell.frustumCulled = false;
  scene.add(shell);
  const points = new THREE.Points(geometry, material);
  points.renderOrder = 1;
  points.frustumCulled = false;
  scene.add(points);
  const arts = [...document.querySelectorAll(".art")];
  const transitions = arts.map((_, i) => ({ from: Math.max(0, i - 1), to: i, p: 0 }));
  function move(state, to) {
    if (state.to === to && state.animation) return;
    state.animation?.cancel();
    if (state.p > 0.5) state.from = state.to;
    state.to = to;
    state.p = state.from === to ? 1 : 0;
    state.animation = anime.animate(state, { p: 1, duration: 850, ease: "inOutSine" });
  }
  const mobile = matchMedia("(max-width:800px)");
  let width, height, ratio;
  function size() {
    width = document.documentElement.clientWidth;
    height = innerHeight;
    ratio = Math.min(devicePixelRatio, 2);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
  }
  size();
  let running = 0,
    last = 0;
  const pointer = { x: 0, y: 0 };
  function aim(e) {
    pointer.x = e.clientX / width - 0.5;
    pointer.y = e.clientY / height - 0.5;
  }
  const entry = { progress: 0 };
  let intro;
  const tilt = { x: 0, y: 0 };
  function display(i, j, p, x, y, w, now) {
    const a = forms[i],
      b = forms[j];
    geometry.setAttribute("position", a.position);
    geometry.setAttribute("destination", b.position);
    geometry.setAttribute("shade", a.light);
    geometry.setAttribute("targetShade", b.light);
    uniforms.phase.value = p;
    uniforms.time.value = now;
    const word = i === 0 ? 1 - p : 0;
    uniforms.intro.value = i === 0 && j === 0 ? entry.progress : 1;
    uniforms.word.value = word;
    uniforms.size.value = ratio * Math.max(0.95, w / (count === 30000 ? 122 : 192)) * (1 - 0.45 * word);
    const sway = 1 - 0.93 * word;
    points.rotation.y =
      (Math.sin(now * 0.65) * 0.11 + tilt.x * 0.34 + Math.sin(p * Math.PI) * 0.64) * sway;
    points.rotation.x = (Math.sin(now * 0.45) * 0.052 + tilt.y * 0.18) * sway;
    shell.visible = (p < 0.14 || p > 0.86) && uniforms.intro.value > 0.84;
    shell.geometry = (p < 0.5 ? a : b).skin;
    shell.rotation.copy(points.rotation);
    const side = w * 1.4;
    camera.zoom = 1 / 1.4;
    camera.updateProjectionMatrix();
    renderer.setViewport(x - side / 2, height - y - side / 2, side, side);
    renderer.render(scene, camera);
  }
  renderer.autoClear = false;
  const mid = (r) => r.top + r.height / 2;
  function draw(ms) {
    running = requestAnimationFrame(draw);
    if (!forms.length) return;
    if (!intro) {
      document.body.classList.add("three");
      intro = anime.animate(entry, { progress: 1, duration: 1250, ease: "outQuad" });
    }
    if (ms - last < 30 && scrollY === lastY && entry.progress === 1) return;
    last = ms;
    lastY = scrollY;
    tilt.x += (pointer.x - tilt.x) * 0.1;
    tilt.y += (pointer.y - tilt.y) * 0.1;
    const boxes = arts.map((a) => a.getBoundingClientRect());
    // Stop compositing the full-screen WebGL layer once the last object has left.
    const lastArt = boxes.at(-1);
    const offscreen = lastArt.bottom < (mobile.matches ? 0 : -0.05 * lastArt.width);
    if (canvas.hidden !== offscreen) canvas.hidden = offscreen;
    if (offscreen) return;
    renderer.clear();
    const hero = boxes[0];
    if (hero.bottom > -30) display(0, 0, 0, width / 2, mid(hero), hero.width, ms / 1000);
    if (forms.length < arts.length) return;
    if (!document.body.classList.contains("assembled")) document.body.classList.add("assembled");
    if (mobile.matches) {
      for (let i = 1; i < boxes.length; i++) {
        const r = boxes[i];
        if (r.top > height || r.bottom < 0) continue;
        const state = transitions[i];
        if (r.top < height - 0.22 * r.height) move(state, i);
        if (state.animation)
          display(state.from, state.to, state.p, width / 2, mid(r), r.width, ms / 1000);
      }
    } else {
      const first = boxes[1],
        end = boxes.at(-1);
      const y = Math.max(mid(first), Math.min(height / 2, mid(end)));
      if (y > height + first.width * 0.55 || y < -first.width * 0.55) return;
      const state = transitions[0];
      let nearest = 1;
      while (
        nearest < boxes.length - 1 &&
        (mid(boxes[nearest]) + mid(boxes[nearest + 1])) * 0.5 < height * 0.54
      )
        nearest++;
      if (y < height + first.width * 0.18) move(state, nearest);
      if (state.animation)
        display(state.from, state.to, state.p, first.left + first.width / 2, y, first.width, ms / 1000);
    }
  }
  let lastY = 0;
  addEventListener("pointermove", aim);
  addEventListener("resize", size);
  draw(performance.now());
  signal.addEventListener("abort", () => {
    document.body.classList.remove("three", "assembled");
    renderer.clear();
    cancelAnimationFrame(running);
    intro?.cancel();
    removeEventListener("resize", size);
    removeEventListener("pointermove", aim);
    forms.forEach((form) => form.skin.dispose());
    skinMaterial.dispose();
    geometry.dispose();
    material.dispose();
    renderer.dispose();
    transitions.forEach((t) => t.animation?.cancel());
  });
}
let session;
function configure() {
  session?.abort();
  session = new AbortController();
  if (!reduced.matches && window.THREE && window.anime) {
    try {
      startScene(session.signal);
    } catch (error) {
      session.abort();
      console.error(error);
    }
  }
}
const sceneCanvas = document.querySelector("canvas");
sceneCanvas.addEventListener("webglcontextlost", (e) => {
  e.preventDefault();
  session?.abort();
});
sceneCanvas.addEventListener("webglcontextrestored", configure);
reduced.addEventListener("change", configure);
configure();

// These examples run entirely on the page and never contact the agent.
const examples = {
  memory: [
    ["Which seat for a 2-hour flight?", "12A. You like the window on short flights."],
    ["Which seat for a 9-hour flight?", "16C. You prefer the aisle on long flights."],
  ],
  schedule: ["Clear all day. Nano skips the text.", "Bring one today. Rain starts at 2."],
  connections: [
    ["What’s assigned to me in Linear?", "Two issues. The login fix is due today."],
    ["Check the transit API for my train.", "The 8:15 is running ten minutes late."],
    ["Run my backup script.", "Done. It copied 12 new files."],
  ],
};
for (const [id, answers] of Object.entries(examples)) {
  const section = document.getElementById(id),
    result = section.querySelector(".result");
  const buttons = section.querySelectorAll("button");
  buttons.forEach(
    (button, i) =>
      (button.onclick = () => {
        buttons.forEach((b) => b.setAttribute("aria-pressed", String(button === b)));
        if (Array.isArray(answers[i]))
          answers[i].forEach((line, j) => (result.children[j].textContent = line));
        else result.textContent = answers[i];
        result.classList.toggle("silent", id === "schedule" && i === 0);
        if (!reduced.matches && window.anime)
          anime.animate(result, { opacity: [0.4, 1], y: [4, 0], duration: 320, ease: "outQuad" });
      }),
  );
}

const approve = document.querySelector(".try");
approve.onclick = () => {
  const status = document.querySelector("#status");
  const done = status.classList.toggle("approved");
  status.textContent = done ? "Approved" : "Awaiting approval";
  approve.textContent = done ? "Reset example" : "Simulate approval";
  if (!reduced.matches && window.anime) anime.animate(status, { opacity: [0.35, 1], duration: 360 });
};
