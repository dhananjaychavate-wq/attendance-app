(() => {
  'use strict';

  // ---------- small helpers ----------
  const $ = id => document.getElementById(id);
  const API = (window.ATTENDANCE_API || '').trim();
  const pad = n => String(n).padStart(2, '0');
  const dateStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  }

  let toastTimer;
  function toast(msg, ms = 3500) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  const hideToast = () => { clearTimeout(toastTimer); $('toast').hidden = true; };

  // ---------- server (the teacher's Google Sheet) ----------
  // Sent as plain text so the browser makes one simple request that Apps Script accepts.
  async function api(action, data) {
    const res = await fetch(API, {
      method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, ...(data || {}) })
    });
    const out = await res.json();
    if (!out.ok) { const e = new Error(out.error || 'Server error'); e.server = true; throw e; }
    return out;
  }
  function problemText(e) {
    if (e && e.server) {
      if (e.message === 'PIN') return 'Wrong PIN. Open the teacher area again.';
      if (e.message === 'LOCKED') return 'Too many wrong PINs. Wait 5 minutes.';
      return e.message;
    }
    return 'No connection. Check the internet and try again.';
  }

  // ---------- state ----------
  const DEFAULT_OPTS = { bgMin: 15, bgRequired: true };
  // what every phone remembers between visits, so the camera screen opens quickly
  let info = { hasPin: false, students: 0, opts: { ...DEFAULT_OPTS }, bgVersion: '', bgImage: null };
  try { info = { ...info, ...(JSON.parse(localStorage.getItem('att-info')) || {}) }; } catch {}
  let online = null; // null = not checked yet
  const admin = { pin: '', students: [], records: [], date: '', opts: null, bg: null, sheetUrl: '' };
  let faceReady = false, faceError = false, camOn = false, camError = '', busy = false, inAdmin = false;

  async function refreshInfo() {
    if (!API) return;
    try {
      const r = await api('info', { bgVersion: info.bgVersion });
      info.hasPin = r.hasPin; info.students = r.students; info.opts = r.opts;
      if (r.bgVersion !== info.bgVersion) { info.bgVersion = r.bgVersion; info.bgImage = r.bg || null; }
      try { localStorage.setItem('att-info', JSON.stringify(info)); } catch {}
      online = true;
    } catch (e) { console.warn(e); online = false; }
    updateHome();
  }

  // ---------- PIN ----------
  // 'enter' opens the teacher area, 'create' makes the first PIN, 'change' replaces it. Resolves true when done.
  function pinDialog(mode) {
    return new Promise(resolve => {
      const dlg = $('pinDlg'), a = $('pinInput'), b = $('pinInput2'), err = $('pinErr');
      const fresh = mode !== 'enter';
      $('pinTitle').textContent = mode === 'create' ? 'Create teacher PIN' : mode === 'change' ? 'New teacher PIN' : 'Teacher PIN';
      $('pinHelp').textContent = fresh
        ? 'Only someone with this PIN can register students, set the background or change records. Use 4 or more digits.'
        : 'Enter the PIN to open the teacher area.';
      a.value = ''; b.value = ''; b.hidden = !fresh; err.textContent = '';
      const finish = ok => { if (dlg.open) dlg.close(); resolve(ok); };
      $('pinForm').onsubmit = async e => {
        e.preventDefault();
        const pin = a.value.trim();
        if (fresh) {
          if (!/^\d{4,12}$/.test(pin)) { err.textContent = 'Use 4 to 12 digits.'; return; }
          if (pin !== b.value.trim()) { err.textContent = 'The two PINs do not match.'; return; }
        }
        err.textContent = 'Checking…'; $('pinOk').disabled = true;
        try {
          if (mode === 'create') await api('createPin', { pin });
          if (mode === 'change') await api('changePin', { pin: admin.pin, newPin: pin });
          else Object.assign(admin, await api('login', { pin, date: dateStr() }));
          admin.pin = pin;
          finish(true);
        } catch (x) {
          err.textContent = x.server && x.message === 'PIN' ? 'Wrong PIN.' : problemText(x);
          a.value = ''; b.value = ''; a.focus();
        } finally { $('pinOk').disabled = false; }
      };
      $('pinCancel').onclick = () => finish(false);
      dlg.oncancel = () => resolve(false);
      dlg.showModal();
      a.focus();
    });
  }

  // Runs a teacher action and shows what went wrong if it fails. Returns the answer, or null.
  async function teacher(action, data, working) {
    toast(working || 'Saving…', 0);
    try {
      const r = await api(action, { pin: admin.pin, ...(data || {}) });
      hideToast();
      return r;
    } catch (e) { console.warn(e); toast(problemText(e), 5000); return null; }
  }

  // ---------- camera ----------
  async function startStream(video, facing) {
    stopStream(video);
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false
    });
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    await video.play().catch(() => {});
  }
  function stopStream(video) {
    if (video.srcObject) { video.srcObject.getTracks().forEach(t => t.stop()); video.srcObject = null; }
  }
  function cameraMessage(e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'Camera is blocked. Allow camera access for this app in your browser settings.';
    if (e && e.name === 'NotFoundError') return 'No camera found on this device.';
    return 'Could not start the camera. Close other apps using it and try again.';
  }

  // Teacher camera: resolves a canvas with the photo, or null if cancelled.
  function cameraDialog(title, facing) {
    return new Promise(resolve => {
      const dlg = $('camDlg'), video = $('camVideo');
      $('camTitle').textContent = title;
      const begin = () => startStream(video, facing).catch(e => toast(cameraMessage(e)));
      const finish = canvas => { stopStream(video); if (dlg.open) dlg.close(); resolve(canvas); };
      $('camSwitch').onclick = () => { facing = facing === 'user' ? 'environment' : 'user'; begin(); };
      $('camCancel').onclick = () => finish(null);
      $('camShoot').onclick = () => {
        if (!video.videoWidth) { toast('Camera is not ready yet.'); return; }
        finish(Engine.toCanvas(video));
      };
      dlg.oncancel = () => { stopStream(video); resolve(null); };
      dlg.showModal();
      begin();
    });
  }

  function pickFile(input) {
    return new Promise(resolve => {
      input.value = '';
      input.onchange = () => resolve(input.files[0] || null);
      input.click();
    });
  }
  async function fileToCanvas(file) {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return Engine.toCanvas(bmp);
    } catch {
      const url = URL.createObjectURL(file);
      try { return Engine.toCanvas(await Engine.loadImage(url)); } finally { URL.revokeObjectURL(url); }
    }
  }
  async function photoFromFile() {
    const f = await pickFile($('filePick'));
    if (!f) return null;
    try { return await fileToCanvas(f); } catch { toast('Could not read that image.'); return null; }
  }

  function faceThumb(canvas, box) {
    const side = Math.min(canvas.width, canvas.height, Math.max(box.w, box.h) * 1.7);
    const sx = Math.min(Math.max(0, box.x + box.w / 2 - side / 2), canvas.width - side);
    const sy = Math.min(Math.max(0, box.y + box.h / 2 - side / 2), canvas.height - side);
    const c = document.createElement('canvas'); c.width = c.height = 160;
    c.getContext('2d').drawImage(canvas, sx, sy, side, side, 0, 0, 160, 160);
    return c.toDataURL('image/jpeg', 0.75);
  }

  // ---------- student screen ----------
  function setupProblem() {
    if (!API) return 'This app is not connected to the attendance sheet yet.';
    if (online === false && !info.hasPin) return 'No connection. Check the internet and reopen the app.';
    if (online === null && !info.hasPin) return '';
    if (!info.hasPin) return 'Welcome! Teacher: tap Teacher to create a PIN, set the attendance background and register students.';
    if (!info.students) return 'No students are registered yet. Ask your teacher.';
    if (info.opts.bgRequired && !info.bgImage) return 'The attendance background is not set yet. Ask your teacher.';
    return '';
  }

  function updateHome() {
    const problem = setupProblem();
    $('setupNotice').hidden = !problem;
    $('setupNotice').textContent = problem;
    let status = 'Ready';
    if (camError) status = camError;
    else if (faceError) status = 'Could not load face recognition. Check the internet connection and reload.';
    else if (!faceReady) status = 'Loading face recognition…';
    else if (!camOn) status = 'Starting camera…';
    else if (busy) status = 'Checking…';
    else if (online === null && API) status = 'Connecting…';
    else if (online === false) status = 'No connection. Check the internet.';
    $('homeStatus').textContent = status;
    $('markBtn').disabled = !!problem || !faceReady || !camOn || busy || online === null;
    $('teacherBtn').disabled = !API;
  }

  async function startHomeCamera() {
    if (inAdmin || document.hidden) return;
    camOn = false;
    try {
      await startStream($('homeVideo'), 'user');
      // the teacher area may have been opened while the camera was still starting
      if (inAdmin || document.hidden) { stopHomeCamera(); return; }
      camOn = true; camError = '';
    } catch (e) { camOn = false; camError = cameraMessage(e); }
    updateHome();
  }
  function stopHomeCamera() { stopStream($('homeVideo')); camOn = false; }

  let resultTimer;
  function showResult(kind, title, text, photo) {
    const r = $('result');
    r.className = 'result ' + kind;
    r.replaceChildren(el('div', {}, el('h3', {}, title), el('p', {}, text)));
    if (photo) r.prepend(el('img', { src: photo, alt: '' }));
    r.hidden = false;
    clearTimeout(resultTimer);
    resultTimer = setTimeout(() => { r.hidden = true; }, 10000);
  }

  async function markAttendance() {
    if (busy) return;
    const video = $('homeVideo');
    if (!video.videoWidth) { toast('Camera is not ready yet.'); return; }
    busy = true; $('result').hidden = true; updateHome();
    try {
      const frame = Engine.toCanvas(video);
      const faces = await Engine.detectFaces(frame);
      if (!faces.length) return showResult('fail', 'No face found', 'Look straight at the camera in good light and try again.');
      if (faces.length > 1) return showResult('fail', 'More than one face', 'Only one student at a time, please.');
      let bgScore = null;
      if (info.opts.bgRequired && info.bgImage) bgScore = await Engine.backgroundScore(frame, info.bgImage, faces);
      const selfie = Engine.toCanvas(frame, 160).toDataURL('image/jpeg', 0.5);
      const r = await api('mark', { descriptor: faces[0].descriptor, bgScore, selfie });
      if (r.status === 'present') showResult('ok', 'Present: ' + r.name, `Roll ${r.roll} · marked at ${r.time}`, r.photo);
      else if (r.status === 'already') showResult('info', r.name, `Already marked present today at ${r.time}.`, r.photo);
      else if (r.status === 'background') showResult('fail', 'Background not recognised', `Hi ${r.name}. Stand in front of the attendance spot so it shows behind you, then try again.`, r.photo);
      else if (r.status === 'nobg') { showResult('fail', 'Not ready', 'The attendance background is not set yet. Ask your teacher.'); refreshInfo(); }
      else showResult('fail', 'Face not recognised', 'Try again, or ask your teacher to register you.');
    } catch (e) {
      console.warn(e);
      showResult('fail', 'Could not mark attendance', problemText(e));
      if (!e.server) refreshInfo();
    } finally { busy = false; updateHome(); }
  }

  // ---------- teacher: records ----------
  function renderRecords() {
    const byStudent = new Map(admin.records.map(r => [r.studentId, r]));
    const known = new Set(admin.students.map(s => s.id));
    const rows = admin.students.map(s => ({ s, rec: byStudent.get(s.id) }));
    for (const r of admin.records) if (!known.has(r.studentId)) rows.push({ s: { id: r.studentId, name: r.name + ' (removed)', roll: r.roll }, rec: r });
    const present = rows.filter(r => r.rec).length;
    $('recSummary').textContent = rows.length ? `Present ${present} · Absent ${rows.length - present}` : 'No students registered yet.';
    $('recList').replaceChildren(...rows.map(({ s, rec }) => {
      const src = (rec && rec.selfie) || s.photo;
      const img = src ? el('img', { src, alt: '' }) : el('div', { class: 'ph' });
      const detail = rec ? `Roll ${s.roll} · ${rec.time}${rec.markedBy === 'Teacher' ? ' · by teacher' : ''}` : `Roll ${s.roll}`;
      const change = async (action, ask) => {
        if (ask && !confirm(ask)) return;
        const r = await teacher(action, { date: admin.date, studentId: s.id });
        if (r) { admin.records = r.records; renderRecords(); }
      };
      const action = rec
        ? el('button', { class: 'small', onclick: () => change('unmark', `Remove the mark for ${s.name}?`) }, 'Undo')
        : el('button', { class: 'small', onclick: () => change('manualMark') }, 'Mark present');
      return el('li', {}, img,
        el('div', { class: 'who' }, el('b', {}, s.name), el('span', {}, detail)),
        el('span', { class: 'pill ' + (rec ? 'p' : 'a') }, rec ? 'Present' : 'Absent'), action);
    }));
    $('sheetLink').hidden = !admin.sheetUrl;
    if (admin.sheetUrl) $('sheetLink').href = admin.sheetUrl;
  }
  async function loadRecords() {
    const date = $('recDate').value || dateStr();
    const r = await teacher('records', { date }, 'Loading…');
    if (r) { admin.date = r.date; admin.records = r.records; renderRecords(); }
  }

  function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheet apps treating names as formulas
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function exportCsv() {
    const recs = new Map(admin.records.map(r => [r.studentId, r]));
    const lines = [['Date', 'Roll', 'Name', 'Status', 'Time', 'Marked by'].map(csvCell).join(',')];
    for (const s of admin.students) {
      const r = recs.get(s.id); recs.delete(s.id);
      lines.push([admin.date, s.roll, s.name, r ? 'Present' : 'Absent', r ? r.time : '', r ? r.markedBy : ''].map(csvCell).join(','));
    }
    for (const r of recs.values()) lines.push([admin.date, r.roll, r.name, 'Present', r.time, r.markedBy].map(csvCell).join(','));
    const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv' }));
    const a = el('a', { href: url, download: `attendance-${admin.date}.csv` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ---------- teacher: students ----------
  function renderStudents() {
    $('stHeading').textContent = `Registered students (${admin.students.length})`;
    $('stList').replaceChildren(...admin.students.map(s => el('li', {},
      s.photo ? el('img', { src: s.photo, alt: '' }) : el('div', { class: 'ph' }),
      el('div', { class: 'who' }, el('b', {}, s.name),
        el('span', {}, `Roll ${s.roll} · ${s.photos} photo${s.photos > 1 ? 's' : ''}`)),
      el('button', { class: 'small', title: 'Add another photo to improve recognition', onclick: () => addStudentPhoto(() => cameraDialog('Extra photo: ' + s.name, 'user'), s) }, '+ Photo'),
      el('button', { class: 'small danger', onclick: async () => {
        if (!confirm(`Delete ${s.name}? Past attendance records are kept.`)) return;
        const r = await teacher('deleteStudent', { id: s.id });
        if (r) { admin.students = r.students; renderStudents(); }
      } }, 'Delete')
    )));
    if (!admin.students.length) $('stList').replaceChildren(el('li', {}, el('span', { class: 'muted' }, 'Nobody yet.')));
  }

  // Reads one face from a photo. `existing` adds the photo to that student; otherwise registers a new one.
  async function addStudentPhoto(getCanvas, existing) {
    let name = '', roll = '';
    if (!existing) {
      name = $('stName').value.trim(); roll = $('stRoll').value.trim();
      if (!name || !roll) { toast('Enter the name and roll number first.'); return; }
    }
    const canvas = await getCanvas();
    if (!canvas) return;
    toast('Checking the photo…', 0);
    let faces;
    try { faces = await Engine.detectFaces(canvas); }
    catch (e) { console.warn(e); toast('Could not check the photo. Check the internet connection and try again.'); return; }
    if (!faces.length) { toast('No face found in the photo. Use a clear, well-lit photo.'); return; }
    if (faces.length > 1) { toast('More than one face in the photo. Use a photo of only this student.'); return; }
    const descriptor = faces[0].descriptor;
    if (existing) {
      let r = await teacher('addPhoto', { id: existing.id, descriptor });
      if (r && r.mismatch) r = confirm(`This does not look like ${existing.name}. Add it anyway?`) ? await teacher('addPhoto', { id: existing.id, descriptor, force: true }) : null;
      if (r && r.students) { admin.students = r.students; renderStudents(); toast('Photo added for ' + existing.name); }
      return;
    }
    const data = { name, roll, descriptor, photo: faceThumb(canvas, faces[0].box) };
    let r = await teacher('addStudent', data);
    if (r && r.rollTaken) { toast('That roll number is already registered.'); return; }
    if (r && r.duplicate) {
      r = confirm(`This face looks like ${r.duplicate.name} (roll ${r.duplicate.roll}), who is already registered. Save anyway?`)
        ? await teacher('addStudent', { ...data, force: true }) : null;
    }
    if (r && r.students) {
      admin.students = r.students; renderStudents();
      $('stName').value = ''; $('stRoll').value = '';
      toast(name + ' registered');
    }
  }

  // ---------- teacher: background ----------
  function renderBackground() {
    const has = !!admin.bg;
    $('bgImg').hidden = !has;
    if (has) $('bgImg').src = admin.bg.image;
    $('bgInfo').textContent = !has ? 'No background saved yet.'
      : admin.bg.points < 150
        ? `Saved, but it has little detail (${admin.bg.points} points). It may not be identified reliably. Try a spot with a poster, board or logo.`
        : `Saved. Detail level is good (${admin.bg.points} points).`;
    $('bgTestBtn').disabled = !has; $('bgRemoveBtn').disabled = !has;
    $('bgTestOut').textContent = '';
  }
  async function setBackground(getCanvas) {
    const canvas = await getCanvas();
    if (!canvas) return;
    toast('Reading the background…', 0);
    let points;
    try { points = await Engine.featureCount(canvas); }
    catch (e) { console.warn(e); toast('Could not read the background. Check the internet connection and try again.'); return; }
    const r = await teacher('setBg', { image: canvas.toDataURL('image/jpeg', 0.8), points });
    if (r) { admin.bg = r.bg; renderBackground(); toast('Background saved'); }
  }
  async function testBackground() {
    const canvas = await cameraDialog('Test selfie', 'user');
    if (!canvas) return;
    $('bgTestOut').textContent = 'Checking…';
    try {
      const faces = await Engine.detectFaces(canvas);
      const score = await Engine.backgroundScore(canvas, admin.bg.image, faces);
      const pass = score >= admin.opts.bgMin;
      $('bgTestOut').textContent = `Match score ${score} (needs ${admin.opts.bgMin}). This selfie would ${pass ? 'PASS' : 'FAIL'} the background check.`;
    } catch (e) { console.warn(e); $('bgTestOut').textContent = 'Could not run the test. Check the internet connection.'; }
  }

  // ---------- teacher: settings ----------
  function renderSettings() {
    $('optBgReq').value = admin.opts.bgRequired ? '1' : '0';
    $('optBg').value = String(admin.opts.bgMin);
    $('optFace').value = String(admin.opts.faceMax);
  }
  async function saveOpts() {
    const r = await teacher('setOpts', { faceMax: parseFloat($('optFace').value), bgMin: parseInt($('optBg').value, 10), bgRequired: $('optBgReq').value === '1' });
    if (r) { admin.opts = r.opts; toast('Saved', 1500); } else renderSettings();
  }

  // ---------- navigation ----------
  function showTab(name) {
    for (const b of document.querySelectorAll('nav.tabs button')) b.classList.toggle('on', b.dataset.tab === name);
    for (const t of ['records', 'students', 'background', 'settings']) $('tab-' + t).hidden = t !== name;
    if (name === 'records') renderRecords();
    if (name === 'students') renderStudents();
    if (name === 'background') renderBackground();
    if (name === 'settings') renderSettings();
  }
  async function openAdmin() {
    if (online === null) await refreshInfo();
    if (online === false) { toast('No connection. Check the internet and try again.'); return; }
    const ok = await pinDialog(info.hasPin ? 'enter' : 'create');
    if (!ok) return;
    info.hasPin = true;
    inAdmin = true; stopHomeCamera();
    $('viewHome').hidden = true; $('viewAdmin').hidden = false; $('teacherBtn').hidden = true;
    $('recDate').value = admin.date;
    showTab(!admin.students.length ? 'students' : (admin.opts.bgRequired && !admin.bg ? 'background' : 'records'));
  }
  function closeAdmin() {
    inAdmin = false; admin.pin = '';
    $('viewAdmin').hidden = true; $('viewHome').hidden = false; $('teacherBtn').hidden = false;
    $('result').hidden = true;
    online = null;
    updateHome(); startHomeCamera(); refreshInfo();
  }

  // ---------- start ----------
  function init() {
    $('todayLabel').textContent = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

    $('teacherBtn').onclick = openAdmin;
    $('adminDoneBtn').onclick = closeAdmin;
    $('markBtn').onclick = markAttendance;
    for (const b of document.querySelectorAll('nav.tabs button')) b.onclick = () => showTab(b.dataset.tab);
    $('recDate').onchange = loadRecords;
    $('csvDayBtn').onclick = exportCsv;
    $('stCamBtn').onclick = () => addStudentPhoto(() => cameraDialog('Student photo', 'user'));
    $('stFileBtn').onclick = () => addStudentPhoto(photoFromFile);
    $('bgCamBtn').onclick = () => setBackground(() => cameraDialog('Background photo', 'environment'));
    $('bgFileBtn').onclick = () => setBackground(photoFromFile);
    $('bgTestBtn').onclick = testBackground;
    $('bgRemoveBtn').onclick = async () => {
      if (!confirm('Remove the saved background?')) return;
      const r = await teacher('removeBg');
      if (r) { admin.bg = null; renderBackground(); }
    };
    for (const id of ['optBgReq', 'optBg', 'optFace']) $(id).onchange = saveOpts;
    $('pinChangeBtn').onclick = async () => { if (await pinDialog('change')) toast('PIN changed'); };

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopHomeCamera();
      else if (!inAdmin) { startHomeCamera(); refreshInfo(); }
    });

    updateHome();
    startHomeCamera();
    refreshInfo();
    Engine.loadFace().then(() => { faceReady = true; }, e => { console.warn(e); faceError = true; }).then(updateHome);
    Engine.loadCv().catch(e => console.warn(e));

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  init();
})();
