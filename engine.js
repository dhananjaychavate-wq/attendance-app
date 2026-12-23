// Face recognition (face-api.js) and background matching (OpenCV ORB features).
// Everything runs on the device; no photo is uploaded anywhere.
const Engine = (() => {
  'use strict';
  const FACE_BASE = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15';
  const CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
  const MAX_SIDE = 640;

  let facePromise = null, cvPromise = null, CV = null;
  let refCache = null; // { key, feat }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.crossOrigin = 'anonymous';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }

  function loadFace() {
    if (!facePromise) {
      facePromise = (async () => {
        await loadScript(FACE_BASE + '/dist/face-api.js');
        const m = FACE_BASE + '/model';
        await Promise.all([
          faceapi.nets.ssdMobilenetv1.loadFromUri(m),
          faceapi.nets.faceLandmark68Net.loadFromUri(m),
          faceapi.nets.faceRecognitionNet.loadFromUri(m)
        ]);
      })().catch(e => { facePromise = null; throw e; });
    }
    return facePromise;
  }

  function loadCv() {
    if (!cvPromise) {
      cvPromise = (async () => {
        await loadScript(CV_URL);
        let c = window.cv;
        if (c instanceof Promise) c = await c;
        if (!c.Mat) {
          await new Promise(resolve => {
            const t = setInterval(() => { if (c.Mat) { clearInterval(t); resolve(); } }, 100);
            c.onRuntimeInitialized = () => { clearInterval(t); resolve(); };
          });
        }
        CV = c; // never return it from an async function: the module object can look like a thenable
      })().catch(e => { cvPromise = null; throw e; });
    }
    return cvPromise;
  }

  // Draw a video / image / canvas onto a new canvas, longest side limited to `max`.
  function toCanvas(source, max = MAX_SIDE) {
    const w = source.videoWidth || source.naturalWidth || source.width;
    const h = source.videoHeight || source.naturalHeight || source.height;
    if (!w || !h) throw new Error('Image is not ready');
    const k = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
    return c;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not read the image'));
      img.src = src;
    });
  }

  async function detectFaces(canvas) {
    await loadFace();
    const opt = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 });
    const res = await faceapi.detectAllFaces(canvas, opt).withFaceLandmarks().withFaceDescriptors();
    return res.map(r => {
      const b = r.detection.box;
      return { box: { x: b.x, y: b.y, w: b.width, h: b.height }, descriptor: Array.from(r.descriptor) };
    });
  }

  function faceDistance(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }

  // Areas of the selfie covered by the student (head + body), so only the background is compared.
  function personRects(faces, W, H) {
    const out = [];
    for (const f of faces) {
      const { x, y, w, h } = f.box;
      out.push([x - 0.35 * w, y - 0.5 * h, x + 1.35 * w, y + 1.25 * h]);
      out.push([x - 1.0 * w, y + 1.1 * h, x + 2.0 * w, H]);
    }
    return out.map(r => [Math.max(0, r[0]), Math.max(0, r[1]), Math.min(W, r[2]), Math.min(H, r[3])]);
  }

  function features(canvas, exclude) {
    const cv = CV;
    const src = cv.imread(canvas), gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    let mask;
    if (exclude && exclude.length) {
      mask = new cv.Mat(gray.rows, gray.cols, cv.CV_8UC1, new cv.Scalar(255));
      for (const r of exclude) {
        cv.rectangle(mask, new cv.Point(Math.round(r[0]), Math.round(r[1])),
          new cv.Point(Math.round(r[2]), Math.round(r[3])), new cv.Scalar(0), -1);
      }
    } else mask = new cv.Mat();
    const orb = new cv.ORB(1500), kps = new cv.KeyPointVector(), des = new cv.Mat();
    orb.detectAndCompute(gray, mask, kps, des);
    const pts = [];
    for (let i = 0; i < kps.size(); i++) { const p = kps.get(i).pt; pts.push([p.x, p.y]); }
    src.delete(); gray.delete(); mask.delete(); orb.delete(); kps.delete();
    return { pts, des, count: pts.length, w: canvas.width, h: canvas.height };
  }

  // Number of feature points that agree on one consistent view of the same scene.
  function matchFeatures(a, b) {
    const cv = CV;
    if (a.count < 8 || b.count < 8) return 0;
    const bf = new cv.BFMatcher(cv.NORM_HAMMING, false), mv = new cv.DMatchVectorVector();
    bf.knnMatch(a.des, b.des, mv, 2);
    const s = [], d = [];
    for (let i = 0; i < mv.size(); i++) {
      const m = mv.get(i);
      if (m.size() >= 2) {
        const m0 = m.get(0), m1 = m.get(1);
        if (m0.distance < 0.75 * m1.distance) {
          s.push(a.pts[m0.queryIdx][0], a.pts[m0.queryIdx][1]);
          d.push(b.pts[m0.trainIdx][0], b.pts[m0.trainIdx][1]);
        }
      }
    }
    bf.delete(); mv.delete();
    const n = s.length / 2;
    if (n < 8) return 0;
    const sm = cv.matFromArray(n, 1, cv.CV_32FC2, s), dm = cv.matFromArray(n, 1, cv.CV_32FC2, d);
    const inl = new cv.Mat();
    const H = cv.findHomography(sm, dm, cv.RANSAC, 3, inl);
    let score = 0;
    if (!H.empty()) {
      const h = H.data64F;
      const det = h[0] * h[4] - h[1] * h[3]; // reject mirrored or wildly distorted fits
      if (det > 0.02 && det < 50) {
        // Matching points must be spread over the picture. A single matching word or logo
        // that also exists somewhere else is not enough.
        const box = (arr, i, bb) => { bb[0] = Math.min(bb[0], arr[2 * i]); bb[1] = Math.min(bb[1], arr[2 * i + 1]); bb[2] = Math.max(bb[2], arr[2 * i]); bb[3] = Math.max(bb[3], arr[2 * i + 1]); };
        const ba = [1e9, 1e9, -1, -1], bb = [1e9, 1e9, -1, -1];
        let count = 0;
        for (let i = 0; i < n; i++) if (inl.data[i]) { count++; box(s, i, ba); box(d, i, bb); }
        const spread = Math.max((ba[2] - ba[0]) * (ba[3] - ba[1]) / (a.w * a.h), (bb[2] - bb[0]) * (bb[3] - bb[1]) / (b.w * b.h));
        if (count && spread >= 0.04) score = count;
      }
    }
    sm.delete(); dm.delete(); inl.delete(); H.delete();
    return score;
  }

  async function refFeatures(refDataUrl) {
    if (refCache && refCache.key === refDataUrl) return refCache.feat;
    if (refCache) { refCache.feat.des.delete(); refCache = null; }
    const feat = features(toCanvas(await loadImage(refDataUrl)), null);
    refCache = { key: refDataUrl, feat };
    return feat;
  }

  // How much detail the background has. Plain walls score low and cannot be identified.
  async function featureCount(canvas) {
    await loadCv();
    const f = features(canvas, null);
    f.des.delete();
    return f.count;
  }

  // Score of the selfie's background against the saved background image (higher = better match).
  async function backgroundScore(selfieCanvas, refDataUrl, faces) {
    await loadCv();
    const ref = await refFeatures(refDataUrl);
    const q = features(selfieCanvas, personRects(faces || [], selfieCanvas.width, selfieCanvas.height));
    try { return matchFeatures(q, ref); } finally { q.des.delete(); }
  }

  return { loadFace, loadCv, toCanvas, loadImage, detectFaces, faceDistance, featureCount, backgroundScore };
})();
