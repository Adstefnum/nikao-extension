// On-device image classifier (offscreen document in Chrome/Edge, an iframe in the
// Firefox background page). NSFWJS MobileNetV2 on TensorFlow.js, bundled in model/.
// Requests come only from background.js ({nikaoOff: 'classify', req}); the answer
// is {scores: [Drawing, Hentai, Neutral, Porn, Sexy]} or {error}. Images never leave
// the device.
const api = globalThis.browser ?? chrome;
const SIZE = 224;
let model = null;
let loading = null;

async function load() {
  await tf.ready(); // WebGL when the GPU allows it, else CPU
  model = await tf.loadLayersModel(api.runtime.getURL('model/model.json'));
  tf.tidy(() => model.predict(tf.zeros([1, SIZE, SIZE, 3])));
}

// Any format the browser can show (JPEG, PNG, WebP, AVIF, GIF first frame; SVG
// through <img>). An offscreen document is never painted, so img.decode() would
// wait forever: createImageBitmap first, the load event for SVG.
async function decode(blob) {
  try {
    return await createImageBitmap(blob);
  } catch {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((ok, fail) => { img.onload = ok; img.onerror = fail; img.src = url; });
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function blobOf(src, opts) {
  const res = await fetch(src, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

// The picture to check: a decoded image plus the part of it to use (the element's crop of a tab screenshot).
async function source(req) {
  if (req.url) return { img: await decode(await blobOf(req.url, { credentials: 'include' })) }; // host_permissions: no CORS taint
  if (req.data) return { img: await decode(await blobOf(req.data)) };
  if (req.shot) {
    // A screenshot of the visible tab, cropped to the element (CSS px * scale).
    const { image, x, y, w, h, vw } = req.shot;
    const img = await decode(await blobOf(image));
    const k = img.width / vw;
    return { img, crop: [x * k, y * k, w * k, h * k] };
  }
  throw new Error('empty request');
}

function draw({ img, crop }, size) {
  const g = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
  if (crop) g.drawImage(img, ...crop, 0, 0, size, size);
  else g.drawImage(img, 0, 0, size, size);
  return g.getImageData(0, 0, size, size);
}

// Second opinion for video frames: Marqo nsfw-image-detection-384 (Apache-2.0), ONNX on WASM.
// It scored 0.07 at most on a normal music video where NSFWJS flagged frames as Hentai 0.66.
// A failure (no WASM, model missing) throws: the background then keeps the NSFWJS answer.
const MARQO = 384;
let marqo = null;
const marqoReady = () => (marqo ??= (async () => {
  ort.env.wasm.wasmPaths = api.runtime.getURL('vendor/');
  ort.env.wasm.numThreads = 1; // the offscreen page is not cross-origin isolated
  return ort.InferenceSession.create(api.runtime.getURL('model/marqo384.q8.onnx'), { executionProviders: ['wasm'] });
})().catch((e) => { marqo = null; throw e; }));

async function marqoNsfw(data) {
  const s = await marqoReady();
  const n = MARQO * MARQO, x = new Float32Array(3 * n), d = data.data;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[c * n + i] = d[i * 4 + c] / 127.5 - 1; // mean 0.5, std 0.5
  const out = await s.run({ input: new ort.Tensor('float32', x, [1, 3, MARQO, MARQO]) });
  const [a, b] = out.logits.data; // [NSFW, SFW]
  return 1 / (1 + Math.exp(b - a));
}

const ready = () => (loading ??= load().catch((e) => { loading = null; throw e; }));

// Downloads and decodes run in parallel (they wait on the network); only the model
// step, a few ms on the GPU, runs one at a time to keep memory steady.
const MAX_FETCH = 8;
let fetching = 0;
const waiting = [];
async function slot(fn) {
  if (fetching >= MAX_FETCH) await new Promise((r) => waiting.push(r));
  fetching++;
  try { return await fn(); } finally { fetching--; waiting.shift()?.(); }
}
let gpu = Promise.resolve();

async function classify(req) {
  if (typeof globalThis.nikaoMock === 'function') return { scores: await globalThis.nikaoMock(req) }; // tests only
  // Marqo is slow on WASM (~2 s a frame on an Intel Mac), so the background asks for it only when NSFWJS flags a video frame.
  if (req.marqo) return { marqo: await marqoNsfw(draw(await slot(() => source(req)), MARQO)) };
  const [src] = await Promise.all([slot(() => source(req)), ready()]);
  const data = draw(src, SIZE);
  const run = gpu.then(async () => {
    const out = tf.tidy(() => model.predict(tf.browser.fromPixels(data).toFloat().div(255).expandDims(0)));
    const scores = Array.from(await out.data());
    out.dispose();
    return { scores };
  });
  gpu = run.catch(() => {});
  return run;
}

api.runtime.onMessage.addListener((msg, _sender, reply) => {
  // Warm-up at browser start, so the first picture doesn't wait for the model.
  if (msg?.nikaoOff === 'warm') return void ready().then(() => reply({ ok: true }), () => reply({ ok: false })), true;
  if (msg?.nikaoOff !== 'classify') return;
  // A stuck download or decode must not hold the picture forever: 15 s at most, 60 s
  // while the model loads.
  const limit = new Promise((_, fail) => setTimeout(() => fail(new Error('timeout')), model ? 15_000 : 60_000));
  Promise.race([classify(msg.req), limit]).then(reply, (e) => reply({ error: String(e?.message ?? e) }));
  return true;
});
