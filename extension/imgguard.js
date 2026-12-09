// On-device image filter, page side. imgguard.css blurs every <img> and <video> from
// the first paint. This script sends each picture near the
// viewport to the background (which asks the on-device model) and unblurs the safe
// ones. Unsafe pictures stay blurred with no way to reveal them; a playing video is
// sampled every 2.5 s and paused + blurred when a frame is unsafe. The background
// closes the page after several unsafe pictures (counted as a blocked try).
(() => {
  const api = globalThis.browser ?? chrome;
  const MIN = 64; // NSFW.minSide
  const FRAME_MS = 2500; // NSFW.frameMs
  // ponytail: video checks off for now (too many false blurs on normal videos); true brings them back, plus video in imgguard.css.
  const VIDEOS = false;
  const OK = 'data-nikao-ok';
  const BAD = 'data-nikao-bad';
  const done = new WeakMap(); // element -> source it was checked for
  const near = new WeakSet(); // elements near the viewport
  const videos = new Set();
  const busy = new WeakSet();
  const retries = new WeakMap();
  const strikes = new WeakMap(); // video -> unsafe frames in a row
  let off = false; // no classifier in this browser: do not blur forever

  const ask = (req) => api.runtime.sendMessage({ nsfw: req }).catch(() => ({ error: true }));

  function mark(el, v) {
    if (v?.off) {
      off = true;
      document.querySelectorAll(`img:not([${OK}]),video:not([${OK}])`).forEach((e) => e.setAttribute(OK, ''));
      return;
    }
    if (v?.unsafe) {
      el.removeAttribute(OK);
      if (el.hasAttribute(BAD)) return;
      // A video blurs on one unsafe frame but pauses and locks only on two in a row (one odd frame is often a false positive).
      if (el instanceof HTMLVideoElement && (strikes.set(el, (strikes.get(el) ?? 0) + 1), strikes.get(el) < 2)) return;
      el.setAttribute(BAD, '');
      if (el instanceof HTMLVideoElement) el.pause();
    } else if (v && !v.error && !v.skip) strikes.delete(el), el.setAttribute(OK, '');
    // An error keeps the picture blurred (fails closed).
  }

  // A small JPEG of an element the page may read (same origin, blob:, data:), or null.
  function frame(el, w, h) {
    if (!w || !h) return null;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 224;
      c.getContext('2d').drawImage(el, 0, 0, 224, 224);
      return c.toDataURL('image/jpeg', 0.85);
    } catch {
      return null; // cross-origin: tainted canvas
    }
  }

  const srcOf = (el) => (el instanceof HTMLImageElement ? el.currentSrc || el.src : el.src);

  async function checkImg(img) {
    if (off) return img.setAttribute(OK, '');
    if (img.hasAttribute(BAD)) return;
    const src = srcOf(img);
    if (!src) return; // nothing shows
    if (!img.complete || !img.naturalWidth) return; // the load listener calls again
    if (done.get(img) === src) return;
    done.set(img, src);
    if (img.naturalWidth < MIN || img.naturalHeight < MIN) return img.setAttribute(OK, '');
    // Same-site, blob: and data: pictures are read from the page itself (no second download: sandboxed
    // frames like claudeusercontent.com refuse it). Other sites: the background downloads it (no CORS taint).
    const own = !/^https?:/.test(src) || new URL(src).origin === location.origin;
    const req = own ? { data: frame(img, img.naturalWidth, img.naturalHeight) } : { url: src };
    if (!req.url && !req.data) return;
    let v = await ask(req);
    if (v?.error && req.url) {
      const data = frame(img, img.naturalWidth, img.naturalHeight); // works when the site sends CORS headers
      if (data) v = await ask({ data });
    }
    if (srcOf(img) !== src) return;
    mark(img, v);
    // A failed check stays blurred (fails closed); keep trying, slower each time (slow model
    // load, a network or DNS stall, the background restarting). Stopping after 3 tries left
    // pictures that never change src (Meet avatars) blurred for good.
    // data-nikao-retry shows the try count in DevTools.
    if (v?.error) {
      const n = (retries.get(img) ?? 0) + 1;
      retries.set(img, n);
      img.setAttribute('data-nikao-retry', String(n));
      setTimeout(() => { done.delete(img); checkImg(img); }, Math.min(3000 * 2 ** (n - 1), 60_000));
    } else {
      retries.delete(img);
      img.removeAttribute('data-nikao-retry');
    }
  }

  async function sample(v) {
    if (off) return v.setAttribute(OK, '');
    if (v.hasAttribute(BAD) || busy.has(v) || v.readyState < 2) return;
    if (v.videoWidth < MIN || v.videoHeight < MIN) return v.setAttribute(OK, '');
    if (v.paused && v.hasAttribute(OK) && done.get(v) === v.currentTime) return;
    busy.add(v);
    try {
      done.set(v, v.currentTime);
      const data = frame(v, v.videoWidth, v.videoHeight); // the raw frame, not the blurred one
      let req = data && { data, video: true };
      if (!req && window === top) {
        // Cross-origin video: crop a screenshot of the tab. The blurred video would
        // look safe on screen, so it shows first and is checked at once.
        if (!v.hasAttribute(OK)) {
          v.setAttribute(OK, '');
          await new Promise((r) => setTimeout(r, 120));
        }
        const r = v.getBoundingClientRect();
        if (r.width >= MIN && r.height >= MIN && r.bottom > 0 && r.top < innerHeight) req = { shot: { x: Math.max(0, r.left), y: Math.max(0, r.top), w: Math.min(r.width, innerWidth - Math.max(0, r.left)), h: Math.min(r.height, innerHeight - Math.max(0, r.top)), vw: innerWidth }, video: true };
      }
      if (req) mark(v, await ask(req));
    } finally {
      busy.delete(v);
    }
  }

  function poster(v) {
    if (!v.poster || done.get(v) === v.poster) return;
    done.set(v, v.poster);
    ask({ url: new URL(v.poster, location.href).href }).then((r) => r?.unsafe && mark(v, r));
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        near.add(e.target);
        if (e.target instanceof HTMLVideoElement) poster(e.target), sample(e.target);
        else checkImg(e.target);
      }
    },
    { rootMargin: '800px' },
  );

  function watch(el) {
    if (el instanceof HTMLImageElement) io.observe(el);
    else if (VIDEOS && el instanceof HTMLVideoElement && !videos.has(el)) {
      videos.add(el);
      io.observe(el);
      for (const ev of ['loadeddata', 'seeked', 'playing']) el.addEventListener(ev, () => sample(el));
      el.addEventListener('play', () => el.hasAttribute(BAD) && el.pause());
    }
  }
  const scan = (root) => root.querySelectorAll?.('img,video').forEach(watch);

  // A new source must not show unblurred, even for one frame: the observer runs
  // before the next paint and removes the mark at once.
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') {
        const el = m.target;
        if (el.hasAttribute(OK) && !off) el.removeAttribute(OK);
        // A new source is a new picture or video (YouTube reuses one <video>): check it again, blurred until then.
        el.removeAttribute(BAD);
        strikes.delete(el);
        done.delete(el);
        if (el instanceof HTMLVideoElement) { if (VIDEOS) poster(el); }
        else if (near.has(el)) checkImg(el);
        continue;
      }
      for (const n of m.addedNodes) if (n.nodeType === 1) (watch(n), scan(n));
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'poster'] });

  // Every image load (new src, srcset swap, lazy load). Load does not bubble: capture.
  document.addEventListener('load', (e) => e.target instanceof HTMLImageElement && near.has(e.target) && checkImg(e.target), true);

  scan(document);
  setInterval(() => {
    for (const v of videos) {
      if (!v.isConnected) videos.delete(v);
      else if (near.has(v) && (!v.paused || !v.hasAttribute(OK))) sample(v);
    }
  }, FRAME_MS);
})();
