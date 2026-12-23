(() => {
  'use strict';

  // ---------- small helpers ----------
  const $ = id => document.getElementById(id);
  const pad = n => String(n).padStart(2, '0');
  const dateStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeStr = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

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

  // ---------- storage (IndexedDB, on this device only) ----------
  const DB = (() => {
    let db;
    function open() {
      return new Promise((resolve, reject) => {
        const r = indexedDB.open('attendance-app', 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore('settings');
          d.createObjectStore('students', { keyPath: 'id' });
          d.createObjectStore('attendance', { keyPath: 'id' }).createIndex('date', 'date');
        };
        r.onsuccess = () => { db = r.result; resolve(); };
        r.onerror = () => reject(r.error);
      });
    }
    function run(store, mode, fn) {
      return new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const q = fn(t.objectStore(store));
        t.oncomplete = () => resolve(q && q.result);
        t.onerror = t.onabort = () => reject(t.error);
      });
    }
    return {
      open,
      get: (s, k) => run(s, 'readonly', o => o.get(k)),
      put: (s, v, k) => run(s, 'readwrite', o => (k === undefined ? o.put(v) : o.put(v, k))),
      del: (s, k) => run(s, 'readwrite', o => o.delete(k)),
      all: s => run(s, 'readonly', o => o.getAll()),
      clear: s => run(s, 'readwrite', o => o.clear()),
      byDate: d => run('attendance', 'readonly', o => o.index('date').getAll(d))
    };
  })();

  // ---------- state ----------
  const DEFAULT_OPTS = { faceMax: 0.5, bgMin: 15, bgRequired: true };
  const state = { students: [], opts: { ...DEFAULT_OPTS }, bg: null, pin: null };
  let faceReady = false, faceError = false, camOn = false, camError = '', busy = false, inAdmin = false;

  async function loadState() {
    state.students = (await DB.all('students')).sort((a, b) =>
      String(a.roll).localeCompare(String(b.roll), undefined, { numeric: true }) || a.name.localeCompare(b.name));
    state.opts = { ...DEFAULT_OPTS, ...((await DB.get('settings', 'opts')) || {}) };
    state.bg = (await DB.get('settings', 'bg')) || null;
    state.pin = (await DB.get('settings', 'pin')) || null;
  }

  // ---------- PIN ----------
  async function hashPin(pin, salt) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // mode 'enter' checks the saved PIN; mode 'create' asks for a new one twice. Resolves true when done.
  function pinDialog(mode) {
    return new Promise(resolve => {
      const dlg = $('pinDlg'), a = $('pinInput'), b = $('pinInput2'), err = $('pinErr');
      const creating = mode === 'create';
      $('pinTitle').textContent = creating ? 'Create teacher PIN' : 'Teacher PIN';
      $('pinHelp').textContent = creating
        ? 'Only someone with this PIN can register students, set the background or change records. Use 4 or more digits.'
        : 'Enter the PIN to open the teacher area.';
      a.value = ''; b.value = ''; b.hidden = !creating; err.textContent = '';
      const finish = ok => { if (dlg.open) dlg.close(); resolve(ok); };
      $('pinForm').onsubmit = async e => {
        e.preventDefault();
        const pin = a.value.trim();
        if (creating) {
          if (!/^\d{4,12}$/.test(pin)) { err.textContent = 'Use 4 to 12 digits.'; return; }
          if (pin !== b.value.trim()) { err.textContent = 'The two PINs do not match.'; return; }
          const salt = newId();
          state.pin = { salt, hash: await hashPin(pin, salt) };
          await DB.put('settings', state.pin, 'pin');
          finish(true);
        } else if ((await hashPin(pin, state.pin.salt)) === state.pin.hash) {
          finish(true);
        } else { err.textContent = 'Wrong PIN.'; a.value = ''; a.focus(); }
      };
      $('pinCancel').onclick = () => finish(false);
      dlg.oncancel = () => resolve(false);
      dlg.showModal();
      a.focus();
    });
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

  function bestMatch(descriptor, skipId) {
    let best = null, dist = Infinity;
    for (const s of state.students) {
      if (s.id === skipId) continue;
      for (const d of s.descriptors) {
        const x = Engine.faceDistance(descriptor, d);
        if (x < dist) { dist = x; best = s; }
      }
    }
    return { student: best, dist };
  }

  // ---------- student screen ----------
  function setupProblem() {
    if (!state.pin) return 'Welcome! Tap Teacher to create a PIN, set the attendance background and register students.';
    if (!state.students.length) return 'No students are registered yet. Tap Teacher to add them.';
    if (state.opts.bgRequired && !state.bg) return 'The attendance background is not set yet. Tap Teacher to set it.';
    return '';
  }

  async function updateHome() {
    const problem = setupProblem();
    $('setupNotice').hidden = !problem;
    $('setupNotice').textContent = problem;
    let status = 'Ready';
    if (camError) status = camError;
    else if (faceError) status = 'Could not load face recognition. Check the internet connection and reload.';
    else if (!faceReady) status = 'Loading face recognition…';
    else if (!camOn) status = 'Starting camera…';
    else if (busy) status = 'Checking…';
    $('homeStatus').textContent = status;
    $('markBtn').disabled = !!problem || !faceReady || !camOn || busy;
    const present = (await DB.byDate(dateStr())).length;
    $('homeCount').textContent = state.students.length ? `Today: ${present} of ${state.students.length} present` : '';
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
    resultTimer = setTimeout(() => { r.hidden = true; }, 8000);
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
      const { student, dist } = bestMatch(faces[0].descriptor);
      if (!student || dist > state.opts.faceMax) {
        return showResult('fail', 'Face not recognised', 'Try again, or ask your teacher to register you.');
      }
      let bgScore = null;
      if (state.opts.bgRequired) {
        bgScore = await Engine.backgroundScore(frame, state.bg.image, faces);
        if (bgScore < state.opts.bgMin) {
          return showResult('fail', 'Background not recognised',
            `Hi ${student.name}. Stand in front of the attendance spot so it shows behind you, then try again.`, student.photo);
        }
      }
      const date = dateStr(), id = date + '|' + student.id;
      const old = await DB.get('attendance', id);
      if (old) return showResult('info', student.name, `Already marked present today at ${timeStr(old.time)}.`, student.photo);
      const small = Engine.toCanvas(frame, 240).toDataURL('image/jpeg', 0.6);
      const time = new Date().toISOString();
      await DB.put('attendance', {
        id, date, studentId: student.id, name: student.name, roll: student.roll, time,
        photo: small, faceDist: +dist.toFixed(3), bgScore, method: 'camera'
      });
      showResult('ok', 'Present: ' + student.name, `Roll ${student.roll} · marked at ${timeStr(time)}`, student.photo);
    } catch (e) {
      console.error(e);
      showResult('fail', 'Something went wrong', 'Check the internet connection and try again.');
    } finally { busy = false; updateHome(); }
  }

  // ---------- teacher: records ----------
  async function renderRecords() {
    const date = $('recDate').value || dateStr();
    const recs = await DB.byDate(date);
    const byStudent = new Map(recs.map(r => [r.studentId, r]));
    const known = new Set(state.students.map(s => s.id));
    const rows = state.students.map(s => ({ s, rec: byStudent.get(s.id) }));
    for (const r of recs) if (!known.has(r.studentId)) rows.push({ s: { id: r.studentId, name: r.name + ' (removed)', roll: r.roll, gone: true }, rec: r });
    const present = rows.filter(r => r.rec).length;
    $('recSummary').textContent = rows.length ? `Present ${present} · Absent ${rows.length - present}` : 'No students registered yet.';
    $('recList').replaceChildren(...rows.map(({ s, rec }) => {
      const img = rec && rec.photo ? el('img', { src: rec.photo, alt: '' })
        : (s.photo ? el('img', { src: s.photo, alt: '' }) : el('div', { class: 'ph' }));
      const detail = rec ? `Roll ${s.roll} · ${timeStr(rec.time)}${rec.method === 'manual' ? ' · by teacher' : ''}` : `Roll ${s.roll}`;
      const action = rec
        ? el('button', { class: 'small', onclick: async () => { if (confirm(`Remove the mark for ${s.name}?`)) { await DB.del('attendance', rec.id); renderRecords(); } } }, 'Undo')
        : el('button', { class: 'small', onclick: async () => {
            await DB.put('attendance', { id: date + '|' + s.id, date, studentId: s.id, name: s.name, roll: s.roll, time: new Date().toISOString(), photo: null, faceDist: null, bgScore: null, method: 'manual' });
            renderRecords();
          } }, 'Mark present');
      return el('li', {}, img,
        el('div', { class: 'who' }, el('b', {}, s.name), el('span', {}, detail)),
        el('span', { class: 'pill ' + (rec ? 'p' : 'a') }, rec ? 'Present' : 'Absent'),
        s.gone && !rec ? null : action);
    }));
  }

  function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheet apps treating names as formulas
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = el('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  async function exportCsv(allDays) {
    const all = allDays ? await DB.all('attendance') : await DB.byDate($('recDate').value || dateStr());
    const dates = allDays ? [...new Set(all.map(r => r.date))].sort() : [$('recDate').value || dateStr()];
    const lines = [['Date', 'Roll', 'Name', 'Status', 'Time', 'Marked by'].map(csvCell).join(',')];
    for (const date of dates) {
      const recs = new Map(all.filter(r => r.date === date).map(r => [r.studentId, r]));
      for (const s of state.students) {
        const r = recs.get(s.id); recs.delete(s.id);
        lines.push([date, s.roll, s.name, r ? 'Present' : 'Absent', r ? timeStr(r.time) : '', r ? (r.method === 'manual' ? 'Teacher' : 'Camera') : ''].map(csvCell).join(','));
      }
      for (const r of recs.values()) lines.push([date, r.roll, r.name, 'Present', timeStr(r.time), r.method === 'manual' ? 'Teacher' : 'Camera'].map(csvCell).join(','));
    }
    download(allDays ? 'attendance-all.csv' : `attendance-${dates[0]}.csv`, '\ufeff' + lines.join('\r\n'), 'text/csv');
  }

  // ---------- teacher: students ----------
  function renderStudents() {
    $('stHeading').textContent = `Registered students (${state.students.length})`;
    $('stList').replaceChildren(...state.students.map(s => el('li', {},
      el('img', { src: s.photo, alt: '' }),
      el('div', { class: 'who' }, el('b', {}, s.name),
        el('span', {}, `Roll ${s.roll} · ${s.descriptors.length} photo${s.descriptors.length > 1 ? 's' : ''}`)),
      el('button', { class: 'small', title: 'Add another photo to improve recognition', onclick: () => addStudentPhoto(() => cameraDialog('Extra photo: ' + s.name, 'user'), s) }, '+ Photo'),
      el('button', { class: 'small danger', onclick: async () => {
        if (!confirm(`Delete ${s.name}? Past attendance records are kept.`)) return;
        await DB.del('students', s.id); await loadState(); renderStudents();
      } }, 'Delete')
    )));
    if (!state.students.length) $('stList').replaceChildren(el('li', {}, el('span', { class: 'muted' }, 'Nobody yet.')));
  }

  // Reads one face from a photo. `existing` adds the photo to that student; otherwise creates a new one.
  async function addStudentPhoto(getCanvas, existing) {
    let name = '', roll = '';
    if (!existing) {
      name = $('stName').value.trim(); roll = $('stRoll').value.trim();
      if (!name || !roll) { toast('Enter the name and roll number first.'); return; }
      if (state.students.some(s => String(s.roll).toLowerCase() === roll.toLowerCase())) { toast('That roll number is already registered.'); return; }
    }
    const canvas = await getCanvas();
    if (!canvas) return;
    toast('Checking the photo…', 0);
    try {
      const faces = await Engine.detectFaces(canvas);
      if (!faces.length) { toast('No face found in the photo. Use a clear, well-lit photo.'); return; }
      if (faces.length > 1) { toast('More than one face in the photo. Use a photo of only this student.'); return; }
      const f = faces[0];
      const dup = bestMatch(f.descriptor, existing && existing.id);
      if (dup.student && dup.dist < 0.45 && !confirm(`This face looks like ${dup.student.name} (roll ${dup.student.roll}), who is already registered. Save anyway?`)) { $('toast').hidden = true; return; }
      if (existing) {
        if (Engine.faceDistance(f.descriptor, existing.descriptors[0]) > 0.6 && !confirm(`This does not look like ${existing.name}. Add it anyway?`)) { $('toast').hidden = true; return; }
        existing.descriptors = [...existing.descriptors, f.descriptor].slice(-5);
        await DB.put('students', existing);
        toast('Photo added for ' + existing.name);
      } else {
        await DB.put('students', { id: newId(), name, roll, descriptors: [f.descriptor], photo: faceThumb(canvas, f.box), created: new Date().toISOString() });
        $('stName').value = ''; $('stRoll').value = '';
        toast(name + ' registered');
      }
      await loadState(); renderStudents();
    } catch (e) { console.error(e); toast('Could not check the photo. Check the internet connection and try again.'); }
  }

  // ---------- teacher: background ----------
  function renderBackground() {
    const has = !!state.bg;
    $('bgImg').hidden = !has;
    if (has) $('bgImg').src = state.bg.image;
    $('bgInfo').textContent = !has ? 'No background saved yet.'
      : state.bg.points < 150
        ? `Saved, but it has little detail (${state.bg.points} points). It may not be identified reliably. Try a spot with a poster, board or logo.`
        : `Saved. Detail level is good (${state.bg.points} points).`;
    $('bgTestBtn').disabled = !has; $('bgRemoveBtn').disabled = !has;
    $('bgTestOut').textContent = '';
  }
  async function setBackground(getCanvas) {
    const canvas = await getCanvas();
    if (!canvas) return;
    toast('Reading the background…', 0);
    try {
      const points = await Engine.featureCount(canvas);
      state.bg = { image: canvas.toDataURL('image/jpeg', 0.85), points, set: new Date().toISOString() };
      await DB.put('settings', state.bg, 'bg');
      renderBackground();
      toast('Background saved');
    } catch (e) { console.error(e); toast('Could not read the background. Check the internet connection and try again.'); }
  }
  async function testBackground() {
    const canvas = await cameraDialog('Test selfie', 'user');
    if (!canvas) return;
    $('bgTestOut').textContent = 'Checking…';
    try {
      const faces = await Engine.detectFaces(canvas);
      const score = await Engine.backgroundScore(canvas, state.bg.image, faces);
      const pass = score >= state.opts.bgMin;
      $('bgTestOut').textContent = `Match score ${score} (needs ${state.opts.bgMin}). This selfie would ${pass ? 'PASS' : 'FAIL'} the background check.`;
    } catch (e) { console.error(e); $('bgTestOut').textContent = 'Could not run the test. Check the internet connection.'; }
  }

  // ---------- teacher: settings ----------
  function renderSettings() {
    $('optBgReq').value = state.opts.bgRequired ? '1' : '0';
    $('optBg').value = String(state.opts.bgMin);
    $('optFace').value = String(state.opts.faceMax);
  }
  async function saveOpts() {
    state.opts = { faceMax: parseFloat($('optFace').value), bgMin: parseInt($('optBg').value, 10), bgRequired: $('optBgReq').value === '1' };
    await DB.put('settings', state.opts, 'opts');
    toast('Saved', 1500);
  }
  async function backup() {
    const data = { app: 'class-attendance', version: 1, exported: new Date().toISOString(),
      students: await DB.all('students'), attendance: await DB.all('attendance'), bg: state.bg, opts: state.opts };
    download(`attendance-backup-${dateStr()}.json`, JSON.stringify(data), 'application/json');
  }
  async function restore() {
    const f = await pickFile($('jsonPick'));
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch { toast('That file is not a valid backup.'); return; }
    if (!data || data.app !== 'class-attendance' || !Array.isArray(data.students) || !Array.isArray(data.attendance)) { toast('That file is not a valid backup.'); return; }
    if (!confirm(`Replace everything on this device with the backup (${data.students.length} students, ${data.attendance.length} records)?`)) return;
    await DB.clear('students'); await DB.clear('attendance');
    for (const s of data.students) if (s && s.id && Array.isArray(s.descriptors)) await DB.put('students', s);
    for (const r of data.attendance) if (r && r.id && r.date) await DB.put('attendance', r);
    if (data.bg && data.bg.image) await DB.put('settings', data.bg, 'bg'); else await DB.del('settings', 'bg');
    if (data.opts) await DB.put('settings', { ...DEFAULT_OPTS, ...data.opts }, 'opts');
    await loadState(); showTab('records');
    toast('Backup restored');
  }
  async function eraseAll() {
    if (!confirm('Erase ALL students, records, the background and the PIN from this device?')) return;
    if (!confirm('This cannot be undone. Erase everything?')) return;
    for (const s of ['students', 'attendance', 'settings']) await DB.clear(s);
    location.reload();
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
    const ok = await pinDialog(state.pin ? 'enter' : 'create');
    if (!ok) return;
    inAdmin = true; stopHomeCamera();
    $('viewHome').hidden = true; $('viewAdmin').hidden = false; $('teacherBtn').hidden = true;
    $('recDate').value = dateStr();
    showTab(!state.students.length ? 'students' : (state.opts.bgRequired && !state.bg ? 'background' : 'records'));
  }
  function closeAdmin() {
    inAdmin = false;
    $('viewAdmin').hidden = true; $('viewHome').hidden = false; $('teacherBtn').hidden = false;
    $('result').hidden = true;
    updateHome(); startHomeCamera();
  }

  // ---------- start ----------
  async function init() {
    $('todayLabel').textContent = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    await DB.open();
    await loadState();

    $('teacherBtn').onclick = openAdmin;
    $('adminDoneBtn').onclick = closeAdmin;
    $('markBtn').onclick = markAttendance;
    for (const b of document.querySelectorAll('nav.tabs button')) b.onclick = () => showTab(b.dataset.tab);
    $('recDate').onchange = renderRecords;
    $('csvDayBtn').onclick = () => exportCsv(false);
    $('csvAllBtn').onclick = () => exportCsv(true);
    $('stCamBtn').onclick = () => addStudentPhoto(() => cameraDialog('Student photo', 'user'));
    $('stFileBtn').onclick = () => addStudentPhoto(photoFromFile);
    $('bgCamBtn').onclick = () => setBackground(() => cameraDialog('Background photo', 'environment'));
    $('bgFileBtn').onclick = () => setBackground(photoFromFile);
    $('bgTestBtn').onclick = testBackground;
    $('bgRemoveBtn').onclick = async () => {
      if (!confirm('Remove the saved background?')) return;
      await DB.del('settings', 'bg'); state.bg = null; renderBackground();
    };
    for (const id of ['optBgReq', 'optBg', 'optFace']) $(id).onchange = saveOpts;
    $('pinChangeBtn').onclick = async () => { if (await pinDialog('create')) toast('PIN changed'); };
    $('backupBtn').onclick = backup;
    $('restoreBtn').onclick = restore;
    $('eraseBtn').onclick = eraseAll;

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopHomeCamera(); else if (!inAdmin) startHomeCamera();
    });

    updateHome();
    startHomeCamera();
    Engine.loadFace().then(() => { faceReady = true; }, e => { console.error(e); faceError = true; }).then(updateHome);
    Engine.loadCv().catch(e => console.error(e));

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  init().catch(e => { console.error(e); $('homeStatus').textContent = 'The app could not start. Reload the page.'; });
})();
