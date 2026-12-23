// Class Attendance server. Paste this whole file into Extensions > Apps Script of a Google Sheet,
// then Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
// The sheet stores the student list, the attendance background and every attendance mark.

var HEADERS = {
  Students: ['id', 'roll', 'name', 'photos', 'descriptors', 'photo', 'created'],
  Attendance: ['date', 'roll', 'name', 'time', 'markedBy', 'studentId', 'faceDistance', 'backgroundScore', 'selfie'],
  Config: ['key', 'value']
};
var DEFAULT_OPTS = { faceMax: 0.5, bgMin: 15, bgRequired: true };
var CHUNK = 40000; // a sheet cell holds at most 50,000 characters

function doGet() {
  return ContentService.createTextOutput('Class Attendance server is running.');
}

function doPost(e) {
  var out;
  try {
    out = handle_(JSON.parse(e.postData.contents));
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function handle_(req) {
  var open = { info: info_, mark: mark_, createPin: createPin_ };
  var admin = {
    login: login_, records: recordsAction_, addStudent: addStudent_, addPhoto: addPhoto_,
    deleteStudent: deleteStudent_, setBg: setBg_, removeBg: removeBg_, setOpts: setOpts_,
    manualMark: manualMark_, unmark: unmark_, changePin: changePin_
  };
  var action = String(req.action || '');
  if (action === 'info') return info_(req);
  if (!open[action] && !admin[action]) throw new Error('Unknown action');
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    if (open[action]) return open[action](req);
    checkPin_(req.pin);
    return admin[action](req);
  } finally {
    lock.releaseLock();
  }
}

// ---------- sheet helpers ----------
function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function tz_() { return ss_().getSpreadsheetTimeZone(); }
function today_() { return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd'); }
function now_() { return Utilities.formatDate(new Date(), tz_(), 'HH:mm'); }

function sheet_(name) {
  var s = ss_().getSheetByName(name);
  if (!s) {
    s = ss_().insertSheet(name);
    // plain text everywhere, so roll numbers and dates are kept exactly as written
    s.getRange(1, 1, s.getMaxRows(), s.getMaxColumns()).setNumberFormat('@');
    s.appendRow(HEADERS[name]);
  }
  return s;
}
function rows_(name) {
  var v = sheet_(name).getDataRange().getValues();
  v.shift();
  return v;
}
// Sheets may hand back a Date for something that looks like one; always turn cells into text.
function cell_(v, kind) {
  if (v instanceof Date) return Utilities.formatDate(v, tz_(), kind === 'time' ? 'HH:mm' : 'yyyy-MM-dd');
  return String(v);
}
function clean_(v, max) {
  var s = String(v == null ? '' : v).replace(/[\r\n\t]/g, ' ').trim().replace(/^[=+\-@']+/, '');
  return s.slice(0, max);
}
function jpeg_(v, max) {
  var s = String(v || '');
  if (s.indexOf('data:image/jpeg;base64,') !== 0 || s.length > max) throw new Error('Bad image');
  return s;
}
function descriptor_(v) {
  if (!Array.isArray(v) || v.length !== 128) throw new Error('Bad face data');
  return v.map(function (x) {
    var n = Number(x);
    if (!isFinite(n)) throw new Error('Bad face data');
    return Math.round(n * 100000) / 100000;
  });
}
function dist_(a, b) {
  var s = 0;
  for (var i = 0; i < 128; i++) { var d = a[i] - b[i]; s += d * d; }
  return Math.sqrt(s);
}

// ---------- config (key, then the value split over as many cells as it needs) ----------
function cfgGet_(key) {
  var rows = rows_('Config');
  for (var i = 0; i < rows.length; i++) if (String(rows[i][0]) === key) return rows[i].slice(1).join('');
  return '';
}
function cfgSet_(key, value) {
  var s = sheet_('Config'), rows = rows_('Config'), arr = [key], text = String(value);
  for (var p = 0; p < text.length; p += CHUNK) arr.push(text.slice(p, p + CHUNK));
  if (arr.length === 1) arr.push('');
  if (arr.length > s.getMaxColumns()) throw new Error('Image is too large');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === key) {
      s.getRange(i + 2, 1, 1, s.getMaxColumns()).clearContent();
      s.getRange(i + 2, 1, 1, arr.length).setValues([arr]);
      return;
    }
  }
  s.appendRow(arr);
}
function opts_() {
  var o = {}, raw = cfgGet_('opts');
  try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
  return {
    faceMax: typeof o.faceMax === 'number' ? o.faceMax : DEFAULT_OPTS.faceMax,
    bgMin: typeof o.bgMin === 'number' ? o.bgMin : DEFAULT_OPTS.bgMin,
    bgRequired: typeof o.bgRequired === 'boolean' ? o.bgRequired : DEFAULT_OPTS.bgRequired
  };
}
function bg_() {
  var raw = cfgGet_('bg');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// ---------- teacher PIN ----------
function hash_(pin, salt) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pin)
    .map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}
function validPin_(pin) {
  if (!/^\d{4,12}$/.test(String(pin || ''))) throw new Error('PIN must be 4 to 12 digits');
  return String(pin);
}
function savePin_(pin) {
  var salt = Utilities.getUuid();
  cfgSet_('pinSalt', salt);
  cfgSet_('pinHash', hash_(validPin_(pin), salt));
}
function checkPin_(pin) {
  var hash = cfgGet_('pinHash');
  if (!hash) throw new Error('NOPIN');
  var lock = {}, now = Date.now();
  try { lock = JSON.parse(cfgGet_('lock') || '{}'); } catch (e) { lock = {}; }
  if (lock.until && now < lock.until) throw new Error('LOCKED');
  if (hash_(String(pin || ''), cfgGet_('pinSalt')) === hash) {
    if (lock.n) cfgSet_('lock', '{}');
    return;
  }
  // after 8 wrong tries the teacher area is locked for 5 minutes
  var n = (lock.n || 0) + 1;
  cfgSet_('lock', JSON.stringify(n >= 8 ? { n: 0, until: now + 5 * 60000 } : { n: n }));
  throw new Error('PIN');
}
function createPin_(req) {
  if (cfgGet_('pinHash')) throw new Error('A PIN already exists');
  savePin_(req.pin);
  return { ok: true };
}
function changePin_(req) {
  savePin_(req.newPin);
  return { ok: true };
}

// ---------- data ----------
function students_() {
  return rows_('Students').map(function (r, i) {
    var d = [];
    try { d = JSON.parse(String(r[4] || '[]')); } catch (e) { d = []; }
    return { row: i + 2, id: String(r[0]), roll: String(r[1]), name: String(r[2]), descriptors: d, photo: String(r[5]) };
  }).filter(function (s) { return s.id; });
}
function publicStudents_() {
  return students_().map(function (s) { return { id: s.id, roll: s.roll, name: s.name, photo: s.photo, photos: s.descriptors.length }; });
}
function nearest_(descriptor, skipId) {
  var best = null, dist = Infinity;
  students_().forEach(function (s) {
    if (s.id === skipId) return;
    s.descriptors.forEach(function (d) {
      if (d.length !== 128) return;
      var x = dist_(descriptor, d);
      if (x < dist) { dist = x; best = s; }
    });
  });
  return { student: best, dist: dist };
}
// Attendance rows without the selfie column, so this stays fast as the sheet grows.
function marks_() {
  var s = sheet_('Attendance'), n = s.getLastRow() - 1;
  if (n < 1) return [];
  return s.getRange(2, 1, n, 6).getValues().map(function (r, i) {
    return { row: i + 2, date: cell_(r[0], 'date'), roll: String(r[1]), name: String(r[2]), time: cell_(r[3], 'time'), markedBy: String(r[4]), studentId: String(r[5]) };
  }).filter(function (m) { return m.studentId; });
}
function records_(date) {
  var list = marks_().filter(function (m) { return m.date === date; });
  if (!list.length) return [];
  var lo = Infinity, hi = 0;
  list.forEach(function (m) { lo = Math.min(lo, m.row); hi = Math.max(hi, m.row); });
  var selfies = sheet_('Attendance').getRange(lo, 9, hi - lo + 1, 1).getValues();
  return list.map(function (m) {
    return { studentId: m.studentId, roll: m.roll, name: m.name, time: m.time, markedBy: m.markedBy, selfie: String(selfies[m.row - lo][0] || '') };
  });
}
function validDate_(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) throw new Error('Bad date');
  return String(d);
}

// ---------- actions any phone may call ----------
function info_(req) {
  var o = opts_(), bg = bg_(), version = bg ? String(bg.version) : '';
  var out = {
    ok: true, hasPin: !!cfgGet_('pinHash'), students: students_().length,
    opts: { bgRequired: o.bgRequired, bgMin: o.bgMin }, bgVersion: version, today: today_()
  };
  if (bg && String(req.bgVersion || '') !== version) out.bg = bg.image;
  return out;
}

// The phone sends the face numbers and its background score; the match against the class list happens here.
function mark_(req) {
  var descriptor = descriptor_(req.descriptor), o = opts_();
  var hit = nearest_(descriptor, null);
  if (!hit.student || hit.dist > o.faceMax) return { ok: true, status: 'unknown' };
  var s = hit.student, score = Number(req.bgScore);
  if (o.bgRequired) {
    if (!bg_()) return { ok: true, status: 'nobg' };
    if (!(score >= o.bgMin)) return { ok: true, status: 'background', name: s.name, photo: s.photo };
  }
  var date = today_();
  var old = marks_().filter(function (m) { return m.date === date && m.studentId === s.id; })[0];
  if (old) return { ok: true, status: 'already', name: s.name, roll: s.roll, time: old.time, photo: s.photo };
  var time = now_(), selfie = '';
  try { selfie = jpeg_(req.selfie, 45000); } catch (e) { selfie = ''; }
  sheet_('Attendance').appendRow([date, s.roll, s.name, time, 'Camera', s.id,
    String(Math.round(hit.dist * 1000) / 1000), o.bgRequired ? String(Math.round(score)) : '', selfie]);
  return { ok: true, status: 'present', name: s.name, roll: s.roll, time: time, photo: s.photo };
}

// ---------- teacher actions (PIN already checked) ----------
function login_(req) {
  var date = req.date ? validDate_(req.date) : today_(), bg = bg_();
  return {
    ok: true, today: today_(), date: date, students: publicStudents_(), records: records_(date), opts: opts_(),
    bg: bg ? { image: bg.image, points: bg.points } : null, sheetUrl: ss_().getUrl()
  };
}
function recordsAction_(req) {
  var date = validDate_(req.date);
  return { ok: true, date: date, records: records_(date) };
}
function addStudent_(req) {
  var name = clean_(req.name, 60), roll = clean_(req.roll, 20);
  if (!name || !roll) throw new Error('Name and roll number are needed');
  var descriptor = descriptor_(req.descriptor), photo = jpeg_(req.photo, 45000);
  var all = students_();
  for (var i = 0; i < all.length; i++) if (all[i].roll.toLowerCase() === roll.toLowerCase()) return { ok: true, rollTaken: true };
  if (!req.force) {
    var dup = nearest_(descriptor, null);
    if (dup.student && dup.dist < 0.45) return { ok: true, duplicate: { name: dup.student.name, roll: dup.student.roll } };
  }
  sheet_('Students').appendRow([Utilities.getUuid(), roll, name, '1', JSON.stringify([descriptor]), photo, today_()]);
  return { ok: true, students: publicStudents_() };
}
function addPhoto_(req) {
  var descriptor = descriptor_(req.descriptor);
  var s = students_().filter(function (x) { return x.id === String(req.id); })[0];
  if (!s) throw new Error('Student not found');
  if (!req.force && s.descriptors.length && dist_(descriptor, s.descriptors[0]) > 0.6) return { ok: true, mismatch: true };
  var list = s.descriptors.concat([descriptor]).slice(-5);
  sheet_('Students').getRange(s.row, 4, 1, 2).setValues([[String(list.length), JSON.stringify(list)]]);
  return { ok: true, students: publicStudents_() };
}
function deleteStudent_(req) {
  var s = students_().filter(function (x) { return x.id === String(req.id); })[0];
  if (s) sheet_('Students').deleteRow(s.row);
  return { ok: true, students: publicStudents_() };
}
function setBg_(req) {
  var image = jpeg_(req.image, 900000), points = Math.round(Number(req.points) || 0);
  cfgSet_('bg', JSON.stringify({ image: image, points: points, version: String(Date.now()) }));
  return { ok: true, bg: { image: image, points: points } };
}
function removeBg_() {
  cfgSet_('bg', '');
  return { ok: true, bg: null };
}
function setOpts_(req) {
  var faceMax = Number(req.faceMax), bgMin = Math.round(Number(req.bgMin));
  if (!(faceMax >= 0.3 && faceMax <= 0.7) || !(bgMin >= 5 && bgMin <= 100)) throw new Error('Bad settings');
  var o = { faceMax: faceMax, bgMin: bgMin, bgRequired: !!req.bgRequired };
  cfgSet_('opts', JSON.stringify(o));
  return { ok: true, opts: o };
}
function manualMark_(req) {
  var date = validDate_(req.date);
  var s = students_().filter(function (x) { return x.id === String(req.studentId); })[0];
  if (!s) throw new Error('Student not found');
  var old = marks_().filter(function (m) { return m.date === date && m.studentId === s.id; })[0];
  if (!old) sheet_('Attendance').appendRow([date, s.roll, s.name, now_(), 'Teacher', s.id, '', '', '']);
  return { ok: true, date: date, records: records_(date) };
}
function unmark_(req) {
  var date = validDate_(req.date), sheet = sheet_('Attendance');
  marks_().filter(function (m) { return m.date === date && m.studentId === String(req.studentId); })
    .sort(function (a, b) { return b.row - a.row; })
    .forEach(function (m) { sheet.deleteRow(m.row); });
  return { ok: true, date: date, records: records_(date) };
}
