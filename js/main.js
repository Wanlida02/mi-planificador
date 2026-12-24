import { state, save, onChange, upsertTask, deleteTask, updateSettings, setWork, setVac, liveTasks, liveWorkEdits, upsertWorkEdit, deleteWorkEdit, mergeRemote, exportable, CATEGORIES, PRIORITIES, uid, liveProjects, upsertProject, deleteProject, PROJECT_COLORS } from './store.js';
import { parseProgramacion } from './programacion.js';
import { refreshFeeds, feedEvents, feedStatus, feedProblems, clearFeedCache } from './feeds.js';
import * as G from './google.js';
import * as LF from './localfile.js';
import { parseVacations, vacationOn, summary as vacSummary } from './vacaciones.js';
import { diffWork, diffSummary } from './workdiff.js';
import { normalizeClientId, isCalendarLink, proxyError, feedUrlError, el, toast, toYMD, fmtDayLong, parseYMD, addDays, mondayOf, hm2min, min2hm, fmtDur, fmtDay, DOW, MONTHS } from './util.js';

const $ = (s) => document.querySelector(s);
const SNAP = 15;
const PRIO_RANK = { alta: 0, media: 1, baja: 2, '': 3 };
const CLIENT_KEY = 'cfs.clientId';
const getClientId = () => { try { return normalizeClientId(localStorage.getItem(CLIENT_KEY) || ''); } catch { return ''; } };
G.setClientId(getClientId());

let anchor = new Date();
let viewDays = 7;
let tab = 'week';
let lastPointerType = 'mouse';

// ======================================================================
// Utilidades de calendario
// ======================================================================
const VIEW_KEY = 'cfs.view', ZOOM_KEY = 'cfs.zoom';
const APP_VERSION = 'v21'; // igual que VERSION en sw.js
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const ZMIN = 26, ZMAX = 130;
function applyZoom(px, keepMin) {
  const sc = $('#cal-scroll');
  const y = sc.clientHeight / 2;
  const mid = keepMin ?? ((sc.scrollTop + y) / ppm() + dayStartMin());
  const v = Math.round(Math.max(ZMIN, Math.min(ZMAX, px)));
  document.documentElement.style.setProperty('--hour', v + 'px');
  lsSet(ZOOM_KEY, v);
  renderWeek();
  sc.scrollTop = (mid - dayStartMin()) * ppm() - y;
}
// ---------- Eventos de iCloud movidos (se muestran ya movidos hasta que iCloud publique el cambio) ----------
const MOVES_KEY = 'cfs.evmoves';
const getMoves = () => { try { return JSON.parse(localStorage.getItem(MOVES_KEY)) || {}; } catch { return {}; } };
const setMoves = (m) => { try { localStorage.setItem(MOVES_KEY, JSON.stringify(m)); } catch {} };
function calEvents(from, to) {
  const fe = feedEvents(from, to);
  const mv = getMoves();
  const keys = Object.keys(mv);
  if (!keys.length) return fe;
  let dirty = false;
  const out = fe.filter((f) => !mv[f.id]);
  for (const k of keys) {
    const m = mv[k], s = new Date(m.start), e = new Date(m.end);
    // iCloud ya refleja el cambio (o el aviso es muy antiguo): olvidarlo
    if (Date.now() - m.at > 12 * 3600e3 || fe.some((f) => f.uid === m.uid && f.start.getTime() === s.getTime() && f.id !== k)) { delete mv[k]; dirty = true; continue; }
    if (s < to && e > from) out.push({ ...m.ev, id: 'mv:' + k, origId: k, occ: m.occ, start: s, end: e, pending: true });
  }
  if (dirty) setMoves(mv);
  return out;
}
const caldavOn = () => !!(state.settings.caldavToken && state.settings.proxy && !proxyError(state.settings.proxy));
async function caldavCall(path, body) {
  const base = state.settings.proxy.trim().split('?')[0].replace(/\/+$/, '');
  let r;
  try { r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Planner-Token': state.settings.caldavToken }, body: body ? JSON.stringify(body) : undefined }); }
  catch { throw new Error('No se pudo conectar con el worker (¿has desplegado la versión nueva?)'); }
  const txt = await r.text();
  let j = {}; try { j = JSON.parse(txt); } catch {}
  if (!r.ok) throw new Error(j.error || (txt && txt.length < 300 ? txt : '') || `El worker respondió ${r.status}`);
  return j;
}
/** Mueve un evento de iCloud (solo esa ocurrencia si se repite). start/end: Date. */
async function moveEvent(ev, start, end) {
  if (!caldavOn()) { toast('Para mover eventos de iCloud, configura «Mover eventos de iCloud» en Ajustes', 5000); return; }
  if (!ev.uid) { toast('Este evento no tiene identificador de iCloud; no se puede mover'); return; }
  const key = ev.origId || ev.id;
  const occ = ev.occ || ev.recurrenceId || (ev.recurring ? ev.start.toISOString() : null);
  const near = (ev.origStart ? new Date(ev.origStart) : ev.start).toISOString(); // para localizarlo en iCloud
  const body = ev.allDay
    ? { uid: ev.uid, occurrence: occ && toYMD(new Date(occ)), allDay: true, start: toYMD(start), end: toYMD(end), near }
    : { uid: ev.uid, occurrence: occ, allDay: false, start: start.toISOString(), end: end.toISOString(), near };
  const mv = getMoves(), prev = mv[key];
  const { start: _s, end: _e, id: _i, origId: _o, pending: _p, ...rest } = ev;
  mv[key] = { uid: ev.uid, occ, start: start.toISOString(), end: end.toISOString(), at: Date.now(), ev: { ...rest, origStart: near } };
  setMoves(mv); render();
  toast('Moviendo en iCloud…');
  try {
    await caldavCall('/caldav/move', body);
    toast(`✓ «${ev.title}» movido en tu calendario de iCloud`);
    setTimeout(async () => { await refreshFeeds(true); render(); }, 30000);
  } catch (e) {
    const m2 = getMoves(); if (prev) m2[key] = prev; else delete m2[key]; setMoves(m2); render();
    toast('⚠︎ No se pudo mover en iCloud: ' + e.message, 7000);
  }
}
const evDur = (ev) => Math.max(15, Math.round((ev.end - ev.start) / 60000));

function visibleDays() {
  const start = viewDays === 7 ? mondayOf(anchor) : new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  return Array.from({ length: viewDays }, (_, i) => addDays(start, i));
}
const hourPx = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hour')) || 48;
const ppm = () => hourPx() / 60;
const snap = (m) => Math.round(m / SNAP) * SNAP;
const dayStartMin = () => state.settings.dayStart * 60;
const dayEndMin = () => state.settings.dayEnd * 60;

function sortTasks(list) {
  return list.sort((a, b) => (PRIO_RANK[a.priority || ''] - PRIO_RANK[b.priority || '']) || ((a.order || 0) - (b.order || 0)));
}
const isScheduled = (t) => !!(t.date && t.start);
const isBlock = (t) => t?.kind === 'block';
const isProj = (t) => t?.kind === 'project';
const isReserve = (t) => isBlock(t) || isProj(t); // reservas de tiempo: no son tareas pendientes
const projOf = (t) => (t?.projectId ? state.projects[t.projectId] : null);
const projName = (t) => { const pr = projOf(t); return pr && !pr.deleted ? pr.name : 'Proyecto'; };
const projColor = (pr) => `var(--p-${pr && !pr.deleted ? pr.color || 'gray' : 'gray'})`;


// ======================================================================
// Programación + cambios a mano (lo que te dicen por otras vías y aún no está en el Excel)
// ======================================================================
const dayEditId = (date) => 'd-' + date; // un único «quitar» o «cambiar horario» por día
/** La programación tal como cuenta para todo (calendario, solapes, vacaciones, huecos): Excel + cambios a mano. */
function workEvents() {
  const edits = liveWorkEdits();
  if (!edits.length) return state.work.events;
  const byDate = new Map(edits.filter((e) => e.op !== 'add').map((e) => [e.date, e]));
  const out = [];
  for (const w of state.work.events) {
    const ed = w.kind === 'trabajo' ? byDate.get(w.date) : null;
    if (!ed) out.push(w);
    else if (ed.op === 'change') out.push({ ...w, id: w.id + '~m', start: ed.start, end: ed.end, manual: ed, orig: w });
  }
  for (const e of edits) if (e.op === 'add') out.push({ id: 'm-' + e.id, kind: 'trabajo', date: e.date, start: e.start, end: e.end, title: e.title || 'Trabajo', detail: '', trip: (e.tripDays || 1) > 1, tripDay: e.tripDay || 1, tripDays: e.tripDays || 1, manual: e });
  return out;
}
/** Días de trabajo del Excel que has quitado a mano (se ven tachados, no ocupan). */
const removedWorkOn = (date) => { const ed = state.workEdits[dayEditId(date)]; return ed && !ed.deleted && ed.op === 'remove' ? state.work.events.filter((w) => w.kind === 'trabajo' && w.date === date) : []; };
const manualTag = (w) => (w.manual ? (w.manual.op === 'add' ? '✎ Añadido a mano' : `✎ Horario cambiado a mano (Excel: ${w.orig.start}–${w.orig.end})`) : '');

/** Tras un cambio a mano: avisa al momento si choca con tareas, citas, vacaciones u otro trabajo. */
function warnWorkClashes(dates) {
  updateConflicts();
  const cs = conflicts.filter((c) => dates.includes(c.date) && String(c.work.id).match(/^m-|~m$/));
  if (!cs.length) return false;
  const c = cs[0];
  const what = c.kind === 'vacaciones' ? `es ${c.other.title.toLowerCase().startsWith('vacaciones') ? '' : 'día de '}«${c.other.title}»` : `choca con «${c.other.title}»`;
  toast(`⚠︎ ${fmtDay(c.date)}: el trabajo ${what}${cs.length > 1 ? ` (y ${cs.length - 1} solape${cs.length > 2 ? 's' : ''} más)` : ''}. Míralo en ⚠︎ Solapes.`, 7000);
  return true;
}
/** Cambia el horario de un bloque de trabajo (añadido a mano o del Excel). */
function workSetHours(w, start, end) {
  if (w.manual?.op === 'add') upsertWorkEdit({ id: w.manual.id, start, end, conflict: null });
  else {
    const orig = w.orig || w;
    if (start === orig.start && end === orig.end) deleteWorkEdit(dayEditId(w.date));
    else upsertWorkEdit({ id: dayEditId(w.date), op: 'change', date: w.date, start, end, conflict: null });
  }
  if (!warnWorkClashes([w.date])) toast(`Trabajo ${fmtDay(w.date)}: ${start}–${end} ✎`);
}
/** Mueve un bloque de trabajo a otro día/hora (si es del Excel: se quita ese día y se añade el nuevo). */
function workMove(w, date, start) {
  const dur = hm2min(w.end) - hm2min(w.start), end = min2hm(Math.min(1440, hm2min(start) + dur));
  if (date === w.date) return workSetHours(w, start, end);
  if (w.manual?.op === 'add') upsertWorkEdit({ id: w.manual.id, date, start, end, conflict: null });
  else {
    upsertWorkEdit({ id: dayEditId(w.date), op: 'remove', date: w.date, start: null, end: null, conflict: null }, { silent: true });
    upsertWorkEdit({ op: 'add', date, start, end, title: (w.orig || w).title, note: `Movido desde el ${fmtDay(w.date)}` });
  }
  if (!warnWorkClashes([date])) toast(`Trabajo → ${fmtDay(date)} ${start}–${end} ✎`);
}
/** «Ya no trabajo este día». */
function workRemove(w) {
  if (w.manual?.op === 'add') deleteWorkEdit(w.manual.id);
  else upsertWorkEdit({ id: dayEditId(w.date), op: 'remove', date: w.date, start: null, end: null, conflict: null });
  toast(`${fmtDay(w.date)}: sin trabajo ✎`);
}
function workRestore(date) { deleteWorkEdit(dayEditId(date)); toast(`${fmtDay(date)}: vuelve a contar lo del Excel`); }

/** Cambiar solo el horario de un día de trabajo. */
function workHoursModal(w) {
  const start = el('input', { type: 'time', value: w.start }), end = el('input', { type: 'time', value: w.end });
  const errBox = el('div', { class: 'err' });
  const orig = w.orig || (w.manual ? null : w);
  openModal(`🕘 Horario · ${fmtDayLong(w.date)}`, [
    el('div', { class: 'row2' }, field('Entrada', start), field('Salida', end)),
    orig ? el('div', { class: 'muted', text: `En el Excel: ${orig.start}–${orig.end}.` }) : null, errBox,
  ], [el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }), el('button', { type: 'submit', class: 'btn primary', text: 'Guardar' })], () => {
    if (!start.value || !end.value || end.value <= start.value) { errBox.textContent = 'La salida tiene que ser después de la entrada.'; return; }
    closeModal(); workSetHours(w, start.value, end.value);
  });
}

/** Ventana para añadir (o editar) trabajo a mano: un día o un viaje de varios días. */
function workModal(edit = null, preset = {}) {
  const s = state.settings;
  const grp = edit?.group ? liveWorkEdits().filter((e) => e.group === edit.group).sort((a, b) => a.date.localeCompare(b.date)) : edit ? [edit] : [];
  const d0 = grp[0]?.date || preset.date || toYMD(addDays(new Date(), 1));
  const from = el('input', { type: 'date', value: d0 });
  const to = el('input', { type: 'date', value: grp.length ? grp[grp.length - 1].date : d0 });
  const isTrip = () => to.value > from.value;
  const start = el('input', { type: 'time', value: edit?.start || preset.start || s.dayWorkStart });
  const end = el('input', { type: 'time', value: edit?.end || (preset.start ? min2hm(Math.min(1440, hm2min(preset.start) + (hm2min(s.dayWorkEnd) - hm2min(s.dayWorkStart)))) : s.dayWorkEnd) });
  let touched = !!edit || !!preset.start;
  start.addEventListener('input', () => { touched = true; }); end.addEventListener('input', () => { touched = true; });
  const syncHours = () => { if (to.value < from.value) to.value = from.value; if (!touched) { start.value = isTrip() ? s.tripStart : s.dayWorkStart; end.value = isTrip() ? s.tripEnd : s.dayWorkEnd; } hint.textContent = isTrip() ? `Viaje de ${Math.round((parseYMD(to.value) - parseYMD(from.value)) / 864e5) + 1} días: este horario cada día.` : 'Un día de trabajo.'; };
  const title = el('input', { value: edit?.title || 'Trabajo', placeholder: 'Qué es (p. ej. Inspección Málaga)' });
  const note = el('textarea', { placeholder: '¿Quién te lo dijo? (p. ej. «Me lo dijo Ana por WhatsApp»)' }); note.value = edit?.note || '';
  const hint = el('div', { class: 'muted' });
  const errBox = el('div', { class: 'err' });
  from.addEventListener('change', syncHours); to.addEventListener('change', syncHours);
  syncHours();
  const body = [
    el('div', { class: 'muted', text: 'Para lo que te dicen por otras vías y aún no está en el Excel. Va encima de la programación: las importaciones no lo borran, y cuenta para los avisos de solapes y de vacaciones.' }),
    title,
    el('div', { class: 'row2' }, field('Desde', from), field('Hasta (viaje de varios días)', to)),
    el('div', { class: 'row2' }, field('Entrada', start), field('Salida', end)),
    hint, field('Nota', note), errBox,
  ];
  const foot = [
    edit ? el('div', { class: 'left' }, el('button', { type: 'button', class: 'btn danger', text: grp.length > 1 ? 'Eliminar viaje' : 'Eliminar', onclick: () => { grp.forEach((e) => deleteWorkEdit(e.id, { silent: true })); save(); closeModal(); toast('Trabajo a mano eliminado'); } })) : null,
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Guardar' }),
  ];
  openModal(edit ? '✎ Editar trabajo a mano' : '💼 Añadir trabajo a mano', body, foot, () => {
    if (!from.value || !start.value || !end.value) { errBox.textContent = 'Necesita día, entrada y salida.'; return; }
    if (end.value <= start.value) { errBox.textContent = 'La salida tiene que ser después de la entrada.'; return; }
    const days = []; for (let d = parseYMD(from.value); toYMD(d) <= to.value; d = addDays(d, 1)) days.push(toYMD(d));
    if (days.length > 31) { errBox.textContent = 'Como mucho 31 días seguidos.'; return; }
    grp.forEach((e) => deleteWorkEdit(e.id, { silent: true }));
    const group = days.length > 1 ? edit?.group || uid() : null;
    days.forEach((date, i) => upsertWorkEdit({ id: grp[i]?.id, op: 'add', date, start: start.value, end: end.value, title: title.value.trim() || 'Trabajo', note: note.value.trim(), group, tripDay: i + 1, tripDays: days.length, conflict: null }, { silent: true }));
    save(); closeModal();
    if (tab === 'week') goTo(parseYMD(days[0]));
    if (!warnWorkClashes(days)) toast(days.length > 1 ? `Viaje añadido: ${fmtDay(days[0])} → ${fmtDay(days[days.length - 1])} ✎` : `Trabajo añadido: ${fmtDay(days[0])} ${start.value}–${end.value} ✎`);
  });
}

/** Lista de todos los cambios a mano (y choques con un Excel nuevo). */
function workEditsModal() {
  const edits = liveWorkEdits().sort((a, b) => a.date.localeCompare(b.date));
  const excelOn = (date) => state.work.events.filter((w) => w.kind === 'trabajo' && w.date === date);
  const desc = (e) => e.op === 'add' ? `➕ ${e.title || 'Trabajo'} ${e.start}–${e.end}${e.tripDays > 1 ? ` (viaje, día ${e.tripDay}/${e.tripDays})` : ''}` : e.op === 'remove' ? '➖ Ya no trabajo este día' : `🕘 Horario cambiado a ${e.start}–${e.end}`;
  const rows = edits.map((e) => {
    const ex = excelOn(e.date);
    return el('div', { class: `wedit${e.conflict ? ' clash' : ''}` },
      el('button', { type: 'button', class: 'wedit-main', onclick: () => { closeModal(); switchTab('week'); goTo(parseYMD(e.date)); } },
        el('b', { class: 'dd', text: fmtDay(e.date) }),
        el('div', {}, el('div', { text: desc(e) }),
          el('div', { class: 'muted', text: `Excel: ${ex.length ? ex.map((w) => `${w.title} ${w.start}–${w.end}`).join(', ') : 'sin trabajo'}${e.note ? ' · ' + e.note : ''}` }),
          e.conflict ? el('div', { class: 'err', text: `⚠︎ El Excel nuevo dice otra cosa para este día: ${e.conflict}` }) : null)),
      el('div', { class: 'seg' },
        e.conflict ? el('button', { type: 'button', class: 'btn small', text: 'Quedarme con lo mío', onclick: () => { upsertWorkEdit({ id: e.id, conflict: null }); workEditsModal(); } }) : null,
        el('button', { type: 'button', class: 'btn small', text: e.conflict ? 'Usar el Excel' : 'Deshacer', onclick: () => { deleteWorkEdit(e.id); edits.length > 1 ? workEditsModal() : closeModal(); } })));
  });
  openModal(`✎ Cambios a mano en el trabajo (${edits.length})`, [
    el('div', { class: 'muted', text: 'Lo que has cambiado a mano encima de la programación. Cuando un Excel nuevo ya lo recoja, el cambio se quita solo.' }),
    ...(rows.length ? rows : [el('div', { class: 'empty', text: 'No hay cambios a mano.' })]),
  ], [el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal })]);
}

/** Al importar: quita los cambios a mano que el Excel ya recoge y marca los que chocan. */
function reconcileWorkEdits(newEvents, years, diff) {
  const changedDates = diff ? new Set([...diff.added, ...diff.removed, ...diff.changed].map((x) => x.date)) : null;
  let done = 0, clash = 0;
  for (const e of liveWorkEdits()) {
    if (!years.includes(+e.date.slice(0, 4))) continue;
    const ex = newEvents.filter((w) => w.kind === 'trabajo' && w.date === e.date);
    const same = ex.some((w) => w.start === e.start && w.end === e.end);
    const resolved = e.op === 'remove' ? !ex.length : same;
    if (resolved) { deleteWorkEdit(e.id, { silent: true }); done++; continue; }
    // ¿choque? el Excel dice algo para ese día que no coincide (y ha cambiado ese día, o es la primera vez que lo vemos)
    const excelSays = ex.length ? ex.map((w) => `${w.title} ${w.start}–${w.end}`).join(', ') : 'sin trabajo';
    const relevant = e.op === 'add' ? ex.length > 0 : e.op === 'change' ? !ex.length || !changedDates || changedDates.has(e.date) : !changedDates || changedDates.has(e.date);
    if (relevant) { upsertWorkEdit({ id: e.id, conflict: excelSays }, { silent: true }); clash++; }
  }
  return { done, clash };
}

/** Bloques ocupados/visibles de un día. */
function itemsForDay(dateStr, fe) {
  const timed = [], allDay = [];
  const vd = state.settings.vacShow !== false ? vacationOn(state.vac, dateStr) : null;
  // los festivos que ya trae el Excel no se repiten
  if (vd && !(vd.kind === 'vacfest' && state.work.events.some((w) => w.date === dateStr && w.kind === 'festivo'))) allDay.push({ type: vd.kind, title: vd.title, date: dateStr, allDay: true, ref: { id: 'vac:' + dateStr, vac: vd } });
  for (const w of workEvents()) {
    if (w.date !== dateStr) continue;
    if (w.kind === 'festivo') allDay.push({ type: 'festivo', title: w.title, date: dateStr, ref: w });
    else timed.push({ type: 'trabajo', date: dateStr, s: hm2min(w.start), e: hm2min(w.end), title: (w.manual ? '✎ ' : '') + w.title, sub: [w.trip ? `Viaje ${w.tripDay}/${w.tripDays}` : 'Trabajo', w.detail, w.manual ? 'a mano' : ''].filter(Boolean).join(' · '), ref: w });
  }
  for (const w of removedWorkOn(dateStr)) allDay.push({ type: 'trabajo-off', title: `Sin trabajo (${w.title})`, date: dateStr, allDay: true, ref: { id: 'off:' + dateStr, off: w } });
  const d0 = parseYMD(dateStr), d1 = addDays(d0, 1);
  for (const f of fe) {
    if (!(f.start < d1 && f.end > d0)) continue;
    if (f.allDay) { allDay.push({ type: f.category, title: f.title, ref: f, date: dateStr, allDay: true }); continue; }
    const cs = f.start < d0 ? d0 : f.start, ce = f.end > d1 ? d1 : f.end;
    const s = cs.getHours() * 60 + cs.getMinutes();
    const e = ce.getTime() === d1.getTime() ? 1440 : ce.getHours() * 60 + ce.getMinutes();
    timed.push({ type: f.category, date: dateStr, s, e, title: f.title, sub: f.location, ref: f });
  }
  for (const t of liveTasks()) {
    // tareas sin hora pero con fecha (p. ej. de Google Tasks): arriba, en la fila de todo el día
    if (!t.start && !t.done && !isReserve(t) && (t.date || t.due) === dateStr) { allDay.push({ type: 'task', title: t.title, task: t, date: dateStr }); continue; }
    if (t.date !== dateStr || !t.start) continue;
    const s = hm2min(t.start);
    timed.push({ type: isBlock(t) ? 'block' : isProj(t) ? 'project' : 'task', date: dateStr, s, e: s + (t.duration || 60), title: isProj(t) ? projName(t) : t.title, task: t });
  }
  return { timed, allDay };
}

function layout(items) {
  items.sort((a, b) => a.s - b.s || (b.e - b.s) - (a.e - a.s));
  let cluster = [], cols = [], clusterEnd = -1;
  const flush = () => { for (const it of cluster) it.ncol = cols.length; cluster = []; cols = []; };
  for (const it of items) {
    if (it.s >= clusterEnd) { flush(); clusterEnd = -1; }
    let c = cols.findIndex((end) => end <= it.s);
    if (c < 0) { c = cols.length; cols.push(0); }
    cols[c] = it.e; it.col = c; cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.e);
  }
  flush();
  return items;
}

// ======================================================================
// Render: semana
// ======================================================================
function renderWeek() {
  const days = visibleDays();
  const n = days.length;
  document.documentElement.style.setProperty('--days', n);
  const today = toYMD(new Date());
  const first = days[0], last = days[n - 1];
  // en el móvil, fecha corta (la fila de arriba comparte sitio con los iconos)
  const narrow = window.innerWidth <= 720, yr = narrow && last.getFullYear() === new Date().getFullYear() ? '' : ` ${last.getFullYear()}`;
  const mon = (d) => (narrow ? MONTHS[d.getMonth()].slice(0, 3) : MONTHS[d.getMonth()]);
  $('#range-label').textContent = n === 1 ? `${first.getDate()} ${mon(first)}${yr}`
    : first.getMonth() === last.getMonth()
      ? `${first.getDate()}–${last.getDate()} ${mon(first)}${yr}`
      : `${first.getDate()} ${MONTHS[first.getMonth()].slice(0, 3)} – ${last.getDate()} ${MONTHS[last.getMonth()].slice(0, 3)}${yr}`;

  const colW = ($('#cal').clientWidth - 52) / n;
  const compact = colW < 80;
  $('#cal').classList.toggle('compact', compact);
  document.querySelectorAll('#view-seg button').forEach((b) => b.classList.toggle('on', +b.dataset.days === n));
  $('#cal-head').replaceChildren(el('div'), ...days.map((d) => {
    const ds = toYMD(d), wk = d.getDay() === 0 || d.getDay() === 6;
    return el('div', { class: `dh${ds === today ? ' today' : ''}${wk ? ' weekend' : ''}`, title: fmtDay(ds), onclick: () => { if (n > 1) { setView(1); goTo(d); } } },
      el('div', { class: 'dow', text: compact ? DOW[d.getDay()].slice(0, 1).toUpperCase() : DOW[d.getDay()] }), el('div', { class: 'dnum', text: d.getDate() }));
  }));

  const fe = calEvents(first, addDays(last, 1));
  const perDay = days.map((d) => itemsForDay(toYMD(d), fe));

  $('#cal-allday').replaceChildren(el('div', { class: 'gutter' }), ...perDay.map((p) =>
    el('div', { class: 'ad' }, p.allDay.map((a) => el('button', { type: 'button', class: `chip ${a.type}${conflictIds.has(a.ref?.id) ? ' conflict' : ''}`, title: a.title, text: (a.type === 'task' ? '☐ ' : '') + a.title, onclick: () => detailSheet(a) })))));

  const grid = $('#cal-grid');
  const hours = el('div', { class: 'hours' });
  for (let h = state.settings.dayStart; h < state.settings.dayEnd; h++) hours.append(el('div', { class: 'hl', text: h === state.settings.dayStart ? '' : `${h}:00` }));
  const height = (dayEndMin() - dayStartMin()) * ppm();
  const cols = days.map((d, i) => {
    const ds = toYMD(d);
    const col = el('div', { class: `day-col${ds === today ? ' today' : ''}${d.getDay() % 6 === 0 ? ' weekend' : ''}`, dataset: { date: ds }, style: { height: height + 'px' } });
    for (const it of layout(perDay[i].timed)) col.append(renderBlock(it));
    if (ds === today) {
      const now = new Date(), m = now.getHours() * 60 + now.getMinutes();
      if (m >= dayStartMin() && m <= dayEndMin()) col.append(el('div', { class: 'now-line', style: { top: (m - dayStartMin()) * ppm() + 'px' } }));
    }
    return col;
  });
  grid.replaceChildren(hours, ...cols);
  const sc = $('#cal-scroll'), sw = sc.offsetWidth - sc.clientWidth;
  $('#cal-head').style.paddingRight = $('#cal-allday').style.paddingRight = sw + 'px';
}

function renderBlock(it) {
  const s = Math.max(it.s, dayStartMin()), e = Math.min(it.e, dayEndMin());
  const top = (s - dayStartMin()) * ppm();
  const h = Math.max((e - s) * ppm(), 16) - 1;
  const w = 100 / it.ncol;
  const style = { top: top + 'px', height: h + 'px', left: `calc(${it.col * w}% + 1px)`, width: `calc(${w}% - 3px)` };
  if (e <= s) style.display = 'none';
  const time = `${min2hm(it.s % 1440)}–${min2hm(Math.min(it.e, 1440) % 1440 || 0).replace(/^00:00$/, '24:00')}`;
  if (it.type !== 'task' && it.type !== 'block' && it.type !== 'project') {
    const movable = !!(it.ref?.feed && caldavOn());
    const b = el('div', { class: `ev ${it.type}${movable ? ' movable' : ''}${it.ref?.pending ? ' pending' : ''}${conflictIds.has(it.ref?.id) ? ' conflict' : ''}`, style, title: `${it.title}\n${time}${it.sub ? '\n' + it.sub : ''}`, onclick: () => { if (!suppressClick && !moveMode) detailSheet(it); } },
      el('div', { class: 't', text: it.title }), el('div', { class: 's', text: [time, it.sub].filter(Boolean).join(' · ') }));
    if (movable) {
      const ev = it.ref, pseudo = { id: ev.id, title: ev.title, duration: evDur(ev), start: min2hm(it.s) };
      b.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType; press(e, { type: 'move', task: pseudo, event: ev, el: b }); });
    }
    if (it.type === 'trabajo') { // el trabajo también se arrastra y se estira (queda como cambio a mano ✎)
      const w = it.ref, pseudo = { id: w.id, title: it.title, duration: hm2min(w.end) - hm2min(w.start), start: w.start };
      b.classList.add('movable'); if (w.manual) b.classList.add('manual');
      b.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType; if (e.target.closest('.rz')) return; press(e, { type: 'move', task: pseudo, work: w, el: b }); });
      b.append(el('div', { class: 'rz', onpointerdown: (e) => { lastPointerType = e.pointerType; press(e, { type: 'resize', task: pseudo, work: w, el: b }); } }));
    }
    return b;
  }
  const t = it.task;
  const blkKind = isBlock(t), prjKind = isProj(t);
  const label = prjKind ? '◆ ' + projName(t) + (t.title && t.title !== projName(t) ? ' · ' + t.title : '') : (blkKind ? '🔒 ' : '') + (t.title || '(sin título)');
  if (prjKind) style['--pc'] = projColor(projOf(t));
  const blk = el('div', { class: `ev task${blkKind ? ' block' : ''}${prjKind ? ' project' : ''}${t.done ? ' done' : ''}${h < 34 ? ' short' : ''}${conflictIds.has(t.id) ? ' conflict' : ''}`, style, dataset: { id: t.id }, title: `${blkKind ? 'Bloqueo de agenda: ' : prjKind ? 'Proyecto: ' : ''}${label}\n${time} (${fmtDur(t.duration)})\nDoble clic para editar · arrastra para mover` },
    el('div', { class: 'row' },
      blkKind || prjKind ? null : el('button', { type: 'button', class: 'ck', 'aria-label': t.done ? 'Marcar pendiente' : 'Marcar hecha', text: t.done ? '✓' : '', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); toggleDone(t); } }),
      el('div', { class: 't', text: label })),
    el('div', { class: 's', text: time }),
    el('div', { class: 'rz', onpointerdown: (e) => press(e, { type: 'resize', task: t, el: blk }) }));
  blk.addEventListener('pointerdown', (e) => press(e, { type: 'move', task: t, el: blk }));
  // un toque/clic → detalle con acciones; doble clic (ratón) → editor completo
  let clickT;
  blk.addEventListener('click', (e) => {
    if (suppressClick || moveMode || e.target.closest('.ck,.rz')) return;
    if (lastPointerType === 'touch') { taskSheet(t.id); return; }
    clearTimeout(clickT); clickT = setTimeout(() => taskSheet(t.id), 240);
  });
  blk.addEventListener('dblclick', (e) => { if (lastPointerType !== 'touch') { clearTimeout(clickT); e.stopPropagation(); taskModal(state.tasks[t.id]); } });
  return blk;
}

// ======================================================================
// Render: lateral y pendientes
// ======================================================================
function card(t, { compact = false } = {}) {
  const today = toYMD(new Date());
  const meta = [];
  if (t.category) meta.push(el('span', { class: `tag cat-${t.category}`, text: t.category }));
  meta.push(el('span', { class: 'tag', text: fmtDur(t.duration || 60) }));
  if (isScheduled(t)) meta.push(el('span', { class: 'tag when', text: `${fmtDay(t.date)} ${t.start}` }));
  if (t.due) meta.push(el('span', { class: `tag${t.due < today && !t.done ? ' overdue' : ''}`, text: `límite ${fmtDay(t.due)}` }));
  if (t.google) meta.push(el('span', { class: 'tag', title: 'Importada de Google Tasks', text: 'G' }));
  const c = el('div', { class: `card${t.done ? ' done' : ''}`, dataset: { id: t.id } },
    el('button', { type: 'button', class: 'ck', text: t.done ? '✓' : '', 'aria-label': 'Hecha', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); toggleDone(t); } }),
    el('div', { class: 'body' }, el('div', { class: 'ct', text: t.title || '(sin título)' }), el('div', { class: 'meta' }, meta)),
    !compact && !t.done ? el('button', { type: 'button', class: 'btn small go', text: isScheduled(t) ? 'Reprogramar' : 'Programar', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); taskModal(t, { focusSchedule: true }); } }) : null);
  c.addEventListener('pointerdown', (e) => press(e, { type: 'card', task: t, el: c }));
  c.addEventListener('click', () => { if (!suppressClick) taskSheet(t.id); });
  return c;
}

function renderSide() {
  const list = sortTasks(liveTasks().filter((t) => !t.done && !isScheduled(t) && !isReserve(t)));
  $('#side-list').replaceChildren(...(list.length ? list.map((t) => card(t, { compact: true })) : [el('div', { class: 'empty', text: 'Nada pendiente de programar 🎉' })]));
  $('#tray-list').replaceChildren(...(list.length ? list.map((t) => card(t, { compact: true })) : [el('div', { class: 'empty', text: 'Nada pendiente de programar 🎉 · pulsa + para crear una tarea' })]));
  $('#tray-title').textContent = list.length ? `Por programar (${list.length})` : 'Nada por programar · pulsa + para crear una tarea';
  $('#tray').classList.toggle('empty', !list.length);
  $('#pending-count').textContent = list.length || '';
}

function renderKanban() {
  const cat = $('#filter-cat').value, showSched = $('#filter-scheduled').checked, showDone = $('#filter-done').checked;
  const tasks = liveTasks().filter((t) => !isReserve(t) && (showDone || !t.done) && (showSched || !isScheduled(t) || t.done && showDone)
    && (!cat || (cat === '-' ? !t.category : t.category === cat)));
  $('#kanban').replaceChildren(...PRIORITIES.map((p) => {
    const items = sortTasks(tasks.filter((t) => (t.priority || '') === p.id));
    return el('div', { class: 'kcol', dataset: { prio: p.id } },
      el('div', { class: 'kcol-head' }, el('span', {}, el('i', { class: `p p-${p.id}` }), p.label), el('span', { class: 'n', text: items.length })),
      el('div', { class: 'kcol-list' }, items.length ? items.map((t) => card(t)) : el('div', { class: 'empty', text: 'Arrastra tareas aquí' })));
  }));
}

function renderFilters() {
  const sel = $('#filter-cat'), v = sel.value;
  sel.replaceChildren(el('option', { value: '', text: 'Todas las categorías' }), ...CATEGORIES.map((c) => el('option', { value: c, text: c })), el('option', { value: '-', text: 'Sin categoría' }));
  sel.value = v;
}

// ======================================================================
// Solapes del trabajo con otras cosas
// ======================================================================
const DISMISS_KEY = 'cfs.conflicts.dismissed', SEEN_KEY = 'cfs.conflicts.seen';
const readSet = (k) => { try { return new Set(JSON.parse(localStorage.getItem(k)) || []); } catch { return new Set(); } };
const writeSet = (k, set) => { try { localStorage.setItem(k, JSON.stringify([...set].slice(-500))); } catch {} };
let conflicts = [], conflictIds = new Set();

function computeConflicts() {
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const today = toYMD(from);
  const work = workEvents().filter((w) => w.kind === 'trabajo' && w.date >= today);
  if (!work.length) return [];
  const to = addDays(parseYMD(work.reduce((m, w) => (w.date > m ? w.date : m), today)), 1);
  const fe = calEvents(from, to).filter((f) => !f.allDay);
  const tasks = liveTasks().filter((t) => isScheduled(t) && !t.done && t.date >= today);
  const at = (date, hm) => { const d = parseYMD(date); d.setMinutes(hm2min(hm)); return d; };
  const out = [];
  const wk = (w) => ({ id: w.id, title: w.title, detail: w.detail, start: w.start, end: w.end });
  work.forEach((w, i) => {
    const ws = at(w.date, w.start), we = at(w.date, w.end);
    const vd = vacationOn(state.vac, w.date);
    if (vd) out.push({ key: `${w.id}|vac:${w.date}`, date: w.date, kind: 'vacaciones', work: wk(w), other: { id: 'vac:' + w.date, type: vd.kind, title: vd.title, start: parseYMD(w.date), end: addDays(parseYMD(w.date), 1), allDay: true } });
    for (const f of fe) if (f.start < we && f.end > ws) out.push({ key: `${w.id}|${f.id}`, date: w.date, kind: 'cita', work: wk(w), other: { id: f.id, type: f.category, title: f.title, start: f.start, end: f.end } });
    for (const t of tasks) {
      if (t.date !== w.date) continue;
      const ts = at(t.date, t.start), te = new Date(ts.getTime() + (t.duration || 60) * 60000);
      if (ts < we && te > ws) out.push({ key: `${w.id}|${t.id}`, date: w.date, kind: 'tarea', work: wk(w), other: { id: t.id, type: 'task', title: t.title, start: ts, end: te, task: t } });
    }
    for (const w2 of work.slice(i + 1)) {
      if (w2.date !== w.date || w2.title === w.title) continue;
      if (at(w2.date, w2.start) < we && at(w2.date, w2.end) > ws) out.push({ key: `${w.id}|${w2.id}`, date: w.date, kind: 'trabajo', work: wk(w), other: { id: w2.id, type: 'trabajo', title: `${w2.title} ${w2.detail || ''}`.trim(), start: at(w2.date, w2.start), end: at(w2.date, w2.end) } });
    }
  });
  const dismissed = readSet(DISMISS_KEY);
  return out.filter((c) => !dismissed.has(c.key)).sort((a, b) => a.date.localeCompare(b.date));
}

let notifyT;
function updateConflicts() {
  conflicts = computeConflicts();
  conflictIds = new Set(conflicts.flatMap((c) => [c.work.id, c.other.id]));
  const btn = $('#conflict-btn');
  btn.hidden = !conflicts.length;
  $('#conflict-count').textContent = conflicts.length;
  // avisar de los nuevos (solo citas y trabajo; las tareas las mueves tú)
  clearTimeout(notifyT);
  notifyT = setTimeout(() => {
    const seen = readSet(SEEN_KEY);
    // solo avisa de lo importante: trabajo en día libre, choques con Luna/Familia, con un bloqueo o con otro trabajo
    const important = (c) => c.kind === 'vacaciones' || c.kind === 'trabajo' || (c.kind === 'cita' && c.other.type === 'familia') || (c.kind === 'tarea' && isBlock(c.other.task));
    const fresh = conflicts.filter((c) => important(c) && !seen.has(c.key));
    conflicts.forEach((c) => seen.add(c.key)); writeSet(SEEN_KEY, seen);
    if (!fresh.length) return;
    const c = fresh[0];
    const msg = fresh.length === 1
      ? `${fmtDay(c.date)}: ${c.work.title} (${c.work.start}–${c.work.end}) choca con “${c.other.title}”`
      : `${fresh.length} solapes nuevos del trabajo con otras cosas. El primero: ${fmtDay(c.date)}, “${c.other.title}”`;
    toast('⚠︎ ' + msg, 7000);
    systemNotify('Solape con el trabajo', msg);
  }, 400);
}

// ---------- Avisos: tareas de prioridad alta y eventos de Luna/Familia ----------
const NOTIF_KEY = 'cfs.notified';
let notifTimers = [];
function upcomingAlerts() {
  const s = state.settings, lead = (s.notifyLead || 15) * 60000, now = Date.now();
  const from = new Date(now - 60 * 60000), to = new Date(now + 26 * 3600000);
  const out = [];
  if (s.notifyHigh !== false) for (const t of liveTasks()) {
    if (!isScheduled(t) || t.done || isReserve(t) || t.priority !== 'alta') continue;
    const st = parseYMD(t.date); st.setMinutes(hm2min(t.start));
    if (st >= from && st <= to) out.push({ key: `t:${t.id}:${t.date}T${t.start}`, at: st.getTime() - lead, start: st.getTime(), title: `⭐ ${t.title}`, body: `${t.start} · tarea de prioridad alta` });
  }
  if (s.notifyFam !== false) for (const f of calEvents(from, to)) {
    if (f.category !== 'familia') continue;
    if (f.allDay) { const d8 = new Date(f.start); d8.setHours(8, 0, 0, 0); out.push({ key: `f:${f.id}`, at: d8.getTime(), start: d8.getTime() + 12 * 3600000, title: `👧 Hoy: ${f.title}`, body: 'Luna / Familia · todo el día' }); }
    else out.push({ key: `f:${f.id}:${f.start.getTime()}`, at: f.start.getTime() - lead, start: f.start.getTime(), title: `👧 ${f.title}`, body: `${hmOf(f.start)}${f.location ? ' · ' + f.location.split(/\n|,/)[0].trim().slice(0, 40) : ''} · Luna / Familia` });
  }
  return out;
}
function scheduleAlerts() {
  notifTimers.forEach(clearTimeout); notifTimers = [];
  let sent = {}; try { sent = JSON.parse(localStorage.getItem(NOTIF_KEY)) || {}; } catch {}
  const now = Date.now();
  for (const k of Object.keys(sent)) if (now - sent[k] > 3 * 864e5) delete sent[k];
  const fire = (a) => {
    let cur = {}; try { cur = JSON.parse(localStorage.getItem(NOTIF_KEY)) || {}; } catch {}
    if (cur[a.key]) return;
    cur[a.key] = Date.now(); try { localStorage.setItem(NOTIF_KEY, JSON.stringify(cur)); } catch {}
    const mins = Math.round((a.start - Date.now()) / 60000);
    const body = a.body + (mins > 0 && mins < 180 ? ` · en ${mins} min` : '');
    systemNotify(a.title, body, a.key);
    if (document.visibilityState === 'visible') toast(`🔔 ${a.title} · ${body}`, 6000);
  };
  for (const a of upcomingAlerts()) {
    if (sent[a.key] || a.start <= now) continue;            // ya avisado o ya empezado: no molestar
    if (a.at <= now) fire(a);                                // tocaba mientras la app estaba cerrada
    else if (a.at - now < 26 * 3600000) notifTimers.push(setTimeout(() => fire(a), a.at - now));
  }
  try { localStorage.setItem(NOTIF_KEY, JSON.stringify(sent)); } catch {}
}
let alertT;
const scheduleAlertsSoon = () => { clearTimeout(alertT); alertT = setTimeout(scheduleAlerts, 800); };

async function systemNotify(title, body, tag = 'conflictos') {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { body, icon: 'icon-512.png', badge: 'icon-180.png', tag });
    else new Notification(title, { body, icon: 'icon-512.png' });
  } catch {}
}

const hmOf = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
function conflictsModal() {
  const dismissed = readSet(DISMISS_KEY);
  const rows = conflicts.map((c) => {
    const label = { cita: c.other.type === 'familia' ? 'Luna / familia' : 'Personal', tarea: isBlock(c.other.task) ? 'Bloqueo de agenda' : isProj(c.other.task) ? 'Proyecto' : 'Tarea', trabajo: 'Otro trabajo', vacaciones: 'Día libre' }[c.kind];
    const row = el('div', { class: `conflict-row k-${c.other.type}` },
      el('div', { class: 'cr-date', text: fmtDay(c.date) }),
      el('div', { class: 'cr-body' },
        el('div', {}, el('b', { text: `${c.work.title}` }), ` ${c.work.detail || ''} · ${c.work.start}–${c.work.end}`),
        el('div', {}, '↔ ', el('b', { text: c.other.title }), c.other.allDay ? ' · todo el día ' : ` · ${hmOf(c.other.start)}–${hmOf(c.other.end)} `, el('span', { class: 'tag', text: label }))),
      el('div', { class: 'cr-actions' },
        el('button', { type: 'button', class: 'btn small', text: 'Ver', onclick: () => { closeModal(); switchTab('week'); goTo(parseYMD(c.date)); } }),
        c.kind === 'tarea' ? el('button', { type: 'button', class: 'btn small', text: '⚡ Mover', title: 'Mover la tarea al próximo hueco libre', onclick: () => {
          const slot = findSlot(c.other.task.duration || 60, c.other.task.id);
          if (!slot) return toast('No hay huecos libres');
          upsertTask({ id: c.other.task.id, ...slot }); toast(`Movida a ${fmtDay(slot.date)} ${slot.start}`); conflictsModal();
        } }) : null,
        el('button', { type: 'button', class: 'btn small', text: 'Ignorar', title: 'No volver a avisar de este solape', onclick: () => { dismissed.add(c.key); writeSet(DISMISS_KEY, dismissed); updateConflicts(); renderWeek(); conflicts.length ? conflictsModal() : closeModal(); } })));
    return row;
  });
  openModal(`⚠︎ Solapes con el trabajo (${conflicts.length})`, [
    el('div', { class: 'muted', text: 'Días de tu programación (FS) que coinciden con citas de tus calendarios, tareas programadas u otro trabajo.' }),
    ...(rows.length ? rows : [el('div', { class: 'empty', text: 'Sin solapes 🎉' })]),
  ], [el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal })]);
}

function renderNotice() {
  const n = $('#notice');
  const probs = feedProblems();
  const wd = checkWorkDiff();
  const clashes = liveWorkEdits().filter((e) => e.conflict).length;
  if (!probs.length && !wd && clashes) {
    n.hidden = false; n.classList.add('info');
    n.replaceChildren(el('span', { text: `✎ ${clashes} cambio${clashes > 1 ? 's' : ''} a mano no coincide${clashes > 1 ? 'n' : ''} con el Excel nuevo` }), el('button', { type: 'button', class: 'btn small', text: 'Revisar', onclick: workEditsModal }));
    return;
  }
  if (!probs.length && wd) {
    n.hidden = false; n.classList.add('info');
    n.replaceChildren(el('span', { text: `📄 La programación ha cambiado: ${diffSummary(wd)}` }), el('button', { type: 'button', class: 'btn small', text: 'Ver cambios', onclick: workDiffModal }));
    return;
  }
  n.classList.remove('info');
  if (!probs.length) { n.hidden = true; return; }
  n.hidden = false;
  n.replaceChildren(el('span', { text: `⚠︎ No se pudo cargar ${probs.map((p) => `«${p.f.name}»`).join(', ')}: ${probs[0].st.error}` }),
    el('button', { type: 'button', class: 'btn small', text: 'Revisar ajustes', onclick: settingsModal }));
}

// ======================================================================
// Proyectos: objetivo semanal, bloques e informe de tiempo
// ======================================================================
let period = 'week', periodAnchor = null;
const COLOR_NAMES = { aqua: 'Turquesa', violet: 'Violeta', yellow: 'Amarillo', magenta: 'Rosa', green: 'Verde', gray: 'Gris' };
const fmtH = (m) => { const h = Math.floor(m / 60), r = Math.round(m % 60); return h && r ? `${h} h ${r} min` : h || !r ? `${h} h` : `${r} min`; };
const fmtHs = (m) => (m / 60).toFixed(m % 60 ? 1 : 0).replace('.', ',') + ' h';

function periodRange(kind, anchor) {
  const a = anchor ? new Date(anchor) : new Date(); a.setHours(0, 0, 0, 0);
  if (kind === 'week') { const f = mondayOf(a); return [f, addDays(f, 7)]; }
  if (kind === 'month') return [new Date(a.getFullYear(), a.getMonth(), 1), new Date(a.getFullYear(), a.getMonth() + 1, 1)];
  return [new Date(a.getFullYear(), 0, 1), new Date(a.getFullYear() + 1, 0, 1)];
}
function periodLabel(kind, [f, t]) {
  if (kind === 'week') { const l = addDays(t, -1); return f.getMonth() === l.getMonth() ? `${f.getDate()}–${l.getDate()} ${MONTHS[f.getMonth()].slice(0, 3)} ${f.getFullYear()}` : `${f.getDate()} ${MONTHS[f.getMonth()].slice(0, 3)} – ${l.getDate()} ${MONTHS[l.getMonth()].slice(0, 3)}`; }
  if (kind === 'month') return `${MONTHS[f.getMonth()].replace(/^./, (c) => c.toUpperCase())} ${f.getFullYear()}`;
  return String(f.getFullYear());
}
/** Minutos de un proyecto entre dos fechas: hechos (ya pasados) y planificados (futuros). */
function projectMinutes(pid, from, to) {
  const now = Date.now(); let done = 0, planned = 0;
  const fs = toYMD(from), ts = toYMD(to);
  for (const t of liveTasks()) {
    if (t.projectId !== pid || !isScheduled(t) || t.date < fs || t.date >= ts) continue;
    if (!isProj(t) && t.kind && t.kind !== 'task') continue;
    const st = parseYMD(t.date); st.setMinutes(hm2min(t.start));
    const end = st.getTime() + (t.duration || 60) * 60000;
    if (isProj(t) ? end <= now : t.done) done += t.duration || 60; else planned += t.duration || 60;
  }
  return { done, planned };
}

function renderProjects() {
  const projects = liveProjects();
  const range = periodRange(period, periodAnchor);
  $('#period-label').textContent = periodLabel(period, range);
  document.querySelectorAll('#period-seg button').forEach((b) => b.classList.toggle('on', b.dataset.p === period));
  const wrap = $('#proj-wrap');
  if (!projects.length) {
    wrap.replaceChildren(el('div', { class: 'proj-empty' },
      el('h3', { text: 'Reserva tiempo para tus proyectos' }),
      el('p', { class: 'muted', text: 'Crea un proyecto (p. ej. «Inversiones»), ponle un objetivo de horas por semana y añade bloques en el calendario. Aquí verás cuánto llevas y cuánto tiempo le dedicas.' }),
      el('button', { type: 'button', class: 'add-btn', text: '＋ Crear mi primer proyecto', onclick: () => projectModal(null) })));
    return;
  }
  const wk = periodRange('week', null);
  const cards = projects.map((p) => {
    const m = projectMinutes(p.id, wk[0], wk[1]);
    const goal = (p.weeklyHours || 0) * 60;
    const max = Math.max(goal, m.done + m.planned, 60);
    const pct = (x) => `${Math.min(100, (x / max) * 100)}%`;
    const status = goal ? (m.done + m.planned >= goal ? (m.done >= goal ? '✓ Objetivo cumplido' : '✓ Objetivo cubierto con lo planificado') : `Faltan ${fmtH(goal - m.done - m.planned)} por planificar`) : 'Sin objetivo semanal';
    return el('div', { class: 'proj-card', style: { '--pc': projColor(p) } },
      el('div', { class: 'proj-head' },
        el('span', { class: 'pdot' }), el('b', { class: 'pname', text: p.name }),
        el('button', { type: 'button', class: 'btn small', text: '✎', 'aria-label': 'Editar proyecto', onclick: () => projectModal(p) })),
      el('div', { class: 'proj-nums' }, el('span', {}, el('b', { text: fmtH(m.done) }), ' hechas'), el('span', { class: 'muted', text: ` · ${fmtH(m.planned)} planificadas` }), goal ? el('span', { class: 'muted', text: ` · objetivo ${fmtH(goal)}` }) : null),
      el('div', { class: 'pbar', role: 'img', 'aria-label': `${p.name}: ${fmtH(m.done)} hechas y ${fmtH(m.planned)} planificadas de ${fmtH(goal)} esta semana` },
        el('i', { class: 'pdone', style: { width: pct(m.done) }, title: `Hechas: ${fmtH(m.done)}` }),
        el('i', { class: 'pplan', style: { width: pct(m.planned) }, title: `Planificadas: ${fmtH(m.planned)}` }),
        goal ? el('i', { class: 'pgoal', style: { left: `calc(${pct(goal)} - 1px)` }, title: `Objetivo: ${fmtH(goal)}` }) : null),
      el('div', { class: 'proj-status muted', text: 'Esta semana · ' + status }),
      el('div', { class: 'seg' },
        el('button', { type: 'button', class: 'btn small', text: '＋ Bloque', onclick: () => taskModal(null, { kind: 'project', projectId: p.id }) }),
        goal && m.done + m.planned < goal ? el('button', { type: 'button', class: 'btn small primary', text: '⚡ Completar objetivo', onclick: () => fillGoal(p) }) : null));
  });
  // informe del periodo
  const rows = projects.map((p) => ({ p, ...projectMinutes(p.id, range[0], range[1]) }));
  const tot = rows.reduce((a, r) => a + r.done, 0), totP = rows.reduce((a, r) => a + r.planned, 0);
  const maxR = Math.max(60, ...rows.map((r) => r.done + r.planned));
  const report = el('div', { class: 'proj-report' },
    el('h3', { text: `Tiempo dedicado · ${periodLabel(period, range)}` }),
    el('div', { class: 'muted', text: `Total ${fmtH(tot)} hechas${totP ? ` · ${fmtH(totP)} planificadas` : ''}` }),
    el('div', { class: 'hbars' }, rows.map((r) => el('div', { class: 'hrow', style: { '--pc': projColor(r.p) } },
      el('span', { class: 'hl', text: r.p.name }),
      el('span', { class: 'htrack', title: `${r.p.name}: ${fmtH(r.done)} hechas, ${fmtH(r.planned)} planificadas` },
        el('i', { class: 'pdone', style: { width: `${(r.done / maxR) * 100}%` } }), el('i', { class: 'pplan', style: { width: `${(r.planned / maxR) * 100}%` } })),
      el('span', { class: 'hv', text: fmtHs(r.done) + (r.planned ? ` (+${fmtHs(r.planned)})` : '') })))),
    el('div', { class: 'legend-mini' }, el('span', {}, el('i', { class: 'lg done' }), 'Hecho'), el('span', {}, el('i', { class: 'lg plan' }), 'Planificado')));
  // últimas 8 semanas por proyecto (columnas pequeñas, una gráfica por proyecto)
  const weeksBack = 8, w0 = mondayOf(new Date());
  const hist = el('div', { class: 'proj-report' }, el('h3', { text: 'Últimas 8 semanas (horas hechas)' }),
    el('div', { class: 'spark-grid' }, projects.map((p) => {
      const vals = Array.from({ length: weeksBack }, (_, i) => { const f = addDays(w0, -7 * (weeksBack - 1 - i)); return { f, m: projectMinutes(p.id, f, addDays(f, 7)).done }; });
      const vmax = Math.max(60, ...vals.map((v) => v.m), (p.weeklyHours || 0) * 60);
      return el('div', { class: 'spark', style: { '--pc': projColor(p) } },
        el('div', { class: 'spark-title' }, el('span', { class: 'pdot' }), p.name, el('span', { class: 'muted', text: ` · media ${fmtHs(vals.reduce((a, v) => a + v.m, 0) / weeksBack)}/sem` })),
        el('div', { class: 'cols' }, vals.map((v) => el('i', { style: { height: `${Math.max(2, (v.m / vmax) * 100)}%` }, class: v.m ? '' : 'zero', title: `Semana del ${v.f.getDate()} ${MONTHS[v.f.getMonth()].slice(0, 3)}: ${fmtH(v.m)}` })),
          p.weeklyHours ? el('b', { class: 'goal-line', style: { bottom: `${((p.weeklyHours * 60) / vmax) * 100}%` }, title: `Objetivo ${p.weeklyHours} h` }) : null),
        el('div', { class: 'cols-x' }, el('span', { text: `${vals[0].f.getDate()} ${MONTHS[vals[0].f.getMonth()].slice(0, 3)}` }), el('span', { text: 'esta sem.' })));
    })));
  wrap.replaceChildren(el('div', { class: 'proj-cards' }, cards), report, hist);
}

function projectModal(p) {
  const isNew = !p;
  const name = el('input', { class: 'title-input', value: p?.name || '', placeholder: 'Nombre (p. ej. Inversiones)' });
  const hours = el('input', { type: 'number', min: 0, max: 80, step: 0.5, value: p?.weeklyHours ?? 0, style: { width: '90px' } });
  const used = liveProjects().filter((x) => x.id !== p?.id).map((x) => x.color);
  let color = p?.color || PROJECT_COLORS.find((c) => !used.includes(c)) || 'gray';
  const sw = el('div', { class: 'seg' });
  const drawSw = () => sw.replaceChildren(...PROJECT_COLORS.map((c) => el('button', { type: 'button', class: `csw${c === color ? ' on' : ''}`, style: { '--pc': `var(--p-${c})` }, 'aria-label': COLOR_NAMES[c], title: COLOR_NAMES[c], onclick: () => { color = c; drawSw(); } })));
  drawSw();
  const err = el('div', { class: 'err' });
  openModal(isNew ? 'Nuevo proyecto' : 'Editar proyecto', [
    name, err,
    el('div', { class: 'row2' }, field('Objetivo semanal (horas)', hours), el('span')),
    field('Color', sw),
    el('div', { class: 'muted', text: 'Cuenta el tiempo de los bloques de este proyecto y de las tareas que asignes a él.' }),
  ], [
    !isNew ? el('div', { class: 'left' }, el('button', { type: 'button', class: 'btn danger', text: 'Eliminar', onclick: () => {
      const n = liveTasks().filter((t) => isProj(t) && t.projectId === p.id).length;
      if (!confirm(`¿Eliminar el proyecto «${p.name}»${n ? ` y sus ${n} bloques` : ''}?`)) return;
      liveTasks().filter((t) => isProj(t) && t.projectId === p.id).forEach((t) => deleteTask(t.id));
      deleteProject(p.id); closeModal(); toast('Proyecto eliminado');
    } })) : null,
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Guardar' }),
  ], () => {
    const n = name.value.trim();
    if (!n) { err.textContent = 'Ponle un nombre.'; name.focus(); return; }
    if (liveProjects().some((x) => x.id !== p?.id && x.name.toLowerCase() === n.toLowerCase())) { err.textContent = 'Ya hay un proyecto con ese nombre.'; return; }
    upsertProject({ id: p?.id, name: n, weeklyHours: Math.max(0, Math.min(80, parseFloat(String(hours.value).replace(',', '.')) || 0)), color });
    closeModal(); toast(isNew ? `Proyecto «${n}» creado` : 'Proyecto guardado');
  });
  if (isNew) setTimeout(() => name.focus(), 50);
}

/** Propone bloques en huecos libres de lo que queda de semana para completar el objetivo. */
function fillGoal(p) {
  const wk = periodRange('week', null);
  const m = projectMinutes(p.id, wk[0], wk[1]);
  let left = (p.weeklyHours || 0) * 60 - m.done - m.planned;
  if (left <= 0) return toast('El objetivo de esta semana ya está cubierto');
  const ps = hm2min(state.settings.planStart || '08:00'), pe = hm2min(state.settings.planEnd || '21:00');
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  const fe = calEvents(wk[0], wk[1]);
  const props = [];
  for (let d = new Date(Math.max(now.setHours(0, 0, 0, 0), wk[0].getTime())); d < wk[1] && left > 0; d = addDays(d, 1)) {
    const ds = toYMD(d);
    const busy = itemsForDay(ds, fe).timed.map((it) => [it.s, it.e]).sort((a, b) => a[0] - b[0]);
    let cur = ds === toYMD(new Date()) ? Math.max(ps, Math.ceil((nowMin + 15) / SNAP) * SNAP) : ps;
    let placed = 0;
    for (const [s0, e0] of [...busy, [pe, pe]]) {
      const gap = Math.min(s0, pe) - cur;
      if (gap >= 30 && left > 0 && placed < 120) {
        const len = Math.min(gap, left, 120 - placed, 120);
        const l2 = Math.max(30, Math.floor(len / SNAP) * SNAP);
        if (l2 <= gap) { props.push({ date: ds, start: min2hm(cur), duration: l2 }); left -= l2; placed += l2; cur += l2; }
      }
      cur = Math.max(cur, e0);
      if (cur >= pe) break;
    }
  }
  if (!props.length) return openModal('Completar objetivo', [el('div', { text: 'No quedan huecos libres esta semana dentro de tu horario de planificación (Ajustes → Horario).' })], [el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal })]);
  const checks = props.map((x) => { const cb = el('input', { type: 'checkbox' }); cb.checked = true; return { x, cb }; });
  openModal(`Completar «${p.name}»`, [
    el('div', { class: 'muted', text: `Te faltan ${fmtH((p.weeklyHours || 0) * 60 - m.done - m.planned)} esta semana. Huecos libres propuestos (puedes desmarcar):` }),
    el('div', { class: 'glist' }, checks.map(({ x, cb }) => el('label', {}, cb, el('div', {}, el('b', { text: fmtDay(x.date) }), ` ${x.start}–${min2hm(hm2min(x.start) + x.duration)} · ${fmtH(x.duration)}`)))),
    left > 0 ? el('div', { class: 'muted', text: `No hay más huecos: quedarían ${fmtH(left)} sin planificar.` }) : null,
  ], [
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Añadir bloques' }),
  ], () => {
    const sel = checks.filter((c) => c.cb.checked);
    sel.forEach(({ x }) => upsertTask({ kind: 'project', projectId: p.id, title: '', ...x, done: false }));
    closeModal(); toast(`${sel.length} bloques de «${p.name}» añadidos`);
  });
}

// ======================================================================
// Buscador: citas de iCloud, tareas, bloqueos, proyectos y días de trabajo
// ======================================================================
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
function searchAll(q) {
  const words = norm(q).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hit = (...fields) => { const h = norm(fields.join(' ')); return words.every((w) => h.includes(w)); };
  const out = [];
  const from = addDays(new Date(), -365), to = addDays(new Date(), 400);
  for (const f of calEvents(from, to)) if (hit(f.title, f.location, f.description, f.feed)) out.push({ kind: f.category, date: toYMD(f.start), time: f.allDay ? 'Todo el día' : `${hmOf(f.start)}–${hmOf(f.end)}`, title: f.title, sub: [f.feed ? `Calendario «${f.feed}»` : '', f.location].filter(Boolean).join(' · '), it: { type: f.category, date: toYMD(f.start), s: f.allDay ? null : f.start.getHours() * 60 + f.start.getMinutes(), e: f.allDay ? null : f.end.getHours() * 60 + f.end.getMinutes() || 1440, allDay: f.allDay, title: f.title, sub: f.location, ref: f } });
  for (const t of liveTasks()) {
    const nm = isProj(t) ? projName(t) : '';
    if (!hit(t.title, t.notes, nm, t.category)) continue;
    out.push({ kind: isBlock(t) ? 'block' : isProj(t) ? 'project' : 'task', date: t.date || t.due || '', time: t.start ? `${t.start}–${endHM(hm2min(t.start) + (t.duration || 60))}` : t.due ? 'Fecha límite' : 'Sin fecha', title: (isBlock(t) ? '🔒 ' : isProj(t) ? '◆ ' + nm + (t.title ? ' · ' : '') : t.done ? '✓ ' : '☐ ') + (t.title || ''), sub: isBlock(t) ? 'Bloqueo de agenda' : isProj(t) ? 'Proyecto' : t.done ? 'Tarea hecha' : 'Tarea', task: t });
  }
  for (const w of workEvents()) if (hit(w.title, w.detail, w.kind === 'festivo' ? 'festivo' : 'trabajo')) out.push({ kind: w.kind === 'festivo' ? 'festivo' : 'trabajo', date: w.date, time: w.kind === 'festivo' ? 'Todo el día' : `${w.start}–${w.end}`, title: w.title, sub: w.kind === 'festivo' ? 'Festivo' : [w.trip ? `Viaje ${w.tripDay}/${w.tripDays}` : 'Trabajo', w.detail].filter(Boolean).join(' · '), it: w.kind === 'festivo' ? null : { type: 'trabajo', date: w.date, s: hm2min(w.start), e: hm2min(w.end), title: w.title, sub: w.detail, ref: w } });
  const today = toYMD(new Date());
  // primero lo próximo (de hoy en adelante, en orden), después lo pasado (lo más reciente primero)
  out.sort((a, b) => { const fa = !a.date || a.date >= today, fb = !b.date || b.date >= today; if (fa !== fb) return fa ? -1 : 1; return fa ? (a.date || '9').localeCompare(b.date || '9') || a.time.localeCompare(b.time) : b.date.localeCompare(a.date); });
  return out;
}
function searchModal() {
  const input = el('input', { type: 'search', placeholder: 'Buscar: médico, dentista, LEMD, Inversiones…', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', style: { width: '100%' } });
  const list = el('div', { class: 'sr-list' });
  const today = toYMD(new Date());
  const draw = () => {
    const q = input.value.trim();
    if (q.length < 2) { list.replaceChildren(el('div', { class: 'muted', text: 'Escribe al menos 2 letras. Busca en tus calendarios de iCloud (un año atrás y adelante), tareas, bloqueos, proyectos y días de trabajo.' })); return; }
    const res = searchAll(q);
    if (!res.length) { list.replaceChildren(el('div', { class: 'muted', text: `Nada encontrado para «${q}».` })); return; }
    let pastHdr = false;
    const items = [el('div', { class: 'muted', text: `${res.length} resultado${res.length > 1 ? 's' : ''}` })];
    for (const r of res.slice(0, 80)) {
      if (!pastHdr && r.date && r.date < today) { pastHdr = true; items.push(el('div', { class: 'sr-hdr', text: 'Pasados' })); }
      items.push(el('button', { type: 'button', class: `sr-row ${r.kind}`, style: r.task && isProj(r.task) ? { '--pc': projColor(projOf(r.task)) } : null, onclick: () => {
        closeModal();
        if (r.date) { switchTab('week'); goTo(parseYMD(r.date)); }
        setTimeout(() => { if (r.task) taskSheet(r.task.id); else if (r.it) detailSheet(r.it); }, 60);
      } },
        el('div', { class: 'sr-date' }, el('b', { text: r.date ? fmtDay(r.date) : '—' }), el('small', { text: r.time })),
        el('div', { class: 'sr-body' }, el('div', { class: 'sr-title', text: r.title }), el('div', { class: 'muted', text: r.sub }))));
    }
    if (res.length > 80) items.push(el('div', { class: 'muted', text: 'Hay más resultados: afina la búsqueda.' }));
    list.replaceChildren(...items);
  };
  let tmr; input.addEventListener('input', () => { clearTimeout(tmr); tmr = setTimeout(draw, 150); });
  openModal('Buscar', [input, list], [el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal })]);
  draw(); setTimeout(() => input.focus(), 60);
}

// ======================================================================
// Hoy: agenda del día elegido y el siguiente, con huecos libres
// ======================================================================
let todayAnchor = null;
function renderToday() {
  const base = todayAnchor || new Date(); base.setHours(0, 0, 0, 0);
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes(), todayStr = toYMD(now);
  const fe = calEvents(base, addDays(base, 2));
  const ps = hm2min(state.settings.planStart || '08:00'), pe = hm2min(state.settings.planEnd || '21:00');
  const out = [];
  // tareas vencidas (fecha límite pasada, sin hacer ni programar)
  const overdue = liveTasks().filter((t) => !t.done && !isScheduled(t) && t.due && t.due < todayStr);
  if (overdue.length && toYMD(base) === todayStr) {
    out.push(el('div', { class: 'ag-day' }, '⏰ Vencidas', el('span', { class: 'muted', text: `${overdue.length}` })));
    for (const t of overdue) out.push(el('button', { type: 'button', class: 'ag-row task', onclick: () => taskSheet(t.id) },
      el('div', { class: 'tm' }, '—'), el('div', { class: 'ti' }, t.title, el('div', { class: 'su', text: 'Fecha límite: ' + fmtDay(t.due) })), el('span')));
  }
  for (let i = 0; i < 2; i++) {
    const d = addDays(base, i), ds = toYMD(d);
    const lab = ds === todayStr ? 'Hoy' : ds === toYMD(addDays(now, 1)) ? 'Mañana' : ds === toYMD(addDays(now, -1)) ? 'Ayer' : '';
    out.push(el('div', { class: 'ag-day' }, lab || fmtDayLong(ds).replace(/^./, (c) => c.toUpperCase()), lab ? el('span', { class: 'muted', text: fmtDayLong(ds) }) : null));
    const { timed, allDay } = itemsForDay(ds, fe);
    const conf = (it) => conflictIds.has(it.ref?.id || it.task?.id);
    for (const a of allDay) out.push(el('button', { type: 'button', class: `ag-row ${a.type}`, onclick: () => detailSheet(a) },
      el('div', { class: 'tm', text: 'Todo el día' }), el('div', { class: 'ti' }, (a.type === 'task' ? '☐ ' : '') + a.title, a.type === 'task' ? el('div', { class: 'su', text: 'Tarea sin hora: tócala para elegir hueco' }) : null), el('span')));
    timed.sort((a, b) => a.s - b.s);
    // huecos libres dentro del horario de planificación
    let cur = ps;
    if (ds === todayStr) cur = Math.max(cur, Math.ceil(nowMin / SNAP) * SNAP);
    const rows = [];
    for (const it of timed) {
      if (it.s - cur >= 30 && it.s > ps && cur < pe) rows.push({ free: [cur, Math.min(it.s, pe)] });
      rows.push({ it });
      cur = Math.max(cur, it.e);
    }
    if (pe - cur >= 30) rows.push({ free: [cur, pe] });
    if (!timed.length && !allDay.length) out.push(el('div', { class: 'ag-empty', text: 'Nada programado.' }));
    for (const r of rows) {
      if (r.free) {
        const [a, b] = r.free;
        out.push(el('div', { class: 'ag-free' }, el('span', { text: `Libre ${min2hm(a)}–${endHM(b)} · ${fmtDur(b - a)}` }),
          el('button', { type: 'button', class: 'btn small', text: '+ Tarea aquí', onclick: () => taskModal(null, { date: ds, start: min2hm(a), duration: Math.min(60, b - a) }) })));
        continue;
      }
      const it = r.it, t = it.task;
      const isNow = ds === todayStr && it.s <= nowMin && it.e > nowMin, past = ds === todayStr && it.e <= nowMin;
      out.push(el('button', { type: 'button', class: `ag-row ${it.type}${t?.done ? ' done' : ''}${isNow ? ' now' : ''}${past ? ' past' : ''}`, style: t && isProj(t) ? { '--pc': projColor(projOf(t)) } : null, onclick: () => detailSheet(it) },
        el('div', { class: 'tm' }, min2hm(it.s), el('small', { text: endHM(Math.min(it.e, 1440)) })),
        el('div', { class: 'ti' }, (t ? (isBlock(t) ? '🔒 ' : isProj(t) ? '◆ ' : t.done ? '✓ ' : '☐ ') : '') + it.title,
          el('div', { class: 'su', text: [it.type === 'trabajo' ? it.sub : t ? (isBlock(t) ? 'Bloqueo de agenda · ' : isProj(t) ? 'Proyecto' + (t.title && t.title !== it.title ? ' · ' + t.title : '') + ' · ' : '') + fmtDur(t.duration || 60) : (CAT_LABEL[it.type] || '') + (it.ref?.location ? ' · ' + it.ref.location : '')].filter(Boolean).join(' · ') }),
          conf(it) ? el('div', { class: 'ag-warn', text: '⚠︎ Se solapa con el trabajo' }) : null),
        isNow ? el('span', { class: 'tag', text: 'Ahora' }) : el('span')));
    }
  }
  $('#agenda').replaceChildren(...out);
}

function render() {
  scheduleAlertsSoon();
  renderNotice();
  updateConflicts();
  updateSuggestBtns();
  updateExcelBtn();
  renderWeek();
  renderSide();
  if (tab === 'backlog') renderKanban();
  if (tab === 'today') renderToday();
  if (tab === 'projects') renderProjects();
}

// ======================================================================
// Arrastrar / redimensionar (ratón y táctil)
// ======================================================================
let dragEndedAt = 0, pressSt = null, drag = null, suppressClick = false, lastTap = { key: '', t: 0 };

function press(e, info) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  lastPointerType = e.pointerType;
  e.stopPropagation();
  if (pressSt) cancelPress();
  pressSt = { x: e.clientX, y: e.clientY, info, touch: e.pointerType !== 'mouse', id: e.pointerId };
  if (info.type === 'resize') { e.preventDefault(); startDrag(e); return; }
  if (pressSt.touch) pressSt.timer = setTimeout(() => { if (pressSt) { navigator.vibrate?.(12); startDrag({ clientX: pressSt.x, clientY: pressSt.y }); } }, 320);
}
function cancelPress() { if (pressSt?.timer) clearTimeout(pressSt.timer); pressSt = null; }

window.addEventListener('pointermove', (e) => {
  if (!pressSt) return;
  if (drag) { e.preventDefault(); moveDrag(e); return; }
  const d = Math.hypot(e.clientX - pressSt.x, e.clientY - pressSt.y);
  if (pressSt.touch) { if (d > 8) cancelPress(); }
  else if (d > 4) startDrag(e);
}, { passive: false });
window.addEventListener('pointerup', (e) => {
  if (!pressSt) return;
  if (drag) { endDrag(e); }
  else if (pressSt.touch) handleTap(pressSt.info);
  cancelPress();
});
window.addEventListener('pointercancel', () => { if (drag) abortDrag(); cancelPress(); });
document.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });

function handleTap(info) {
  const key = info.type + (info.task?.id || info.date || '');
  const now = Date.now();
  lastTap = { key, t: now };
}

function startDrag(e) {
  const info = pressSt.info;
  if (pressSt.touch && info.el) info.el.classList.add('lifted');
  if (pressSt.timer) clearTimeout(pressSt.timer);
  drag = { ...info, x: e.clientX, y: e.clientY };
  document.body.classList.add('is-dragging');
  if (info.type === 'move') {
    const r = info.el.getBoundingClientRect();
    drag.grab = Math.max(0, (pressSt.y - r.top) / ppm());
    drag.inCal = true;
    info.el.classList.add('dragging');
    drag.ghost = info.el.cloneNode(true);
    drag.ghost.classList.remove('dragging', 'lifted', 'pending'); drag.ghost.classList.add('ghost');
    Object.assign(drag.ghost.style, { left: '2px', width: 'calc(100% - 6px)' });
  } else if (info.type === 'resize') {
    drag.start = hm2min(info.task.start);
    drag.inCal = true;
    // mantener la distancia entre el dedo y el borde inferior (el borde sigue al dedo)
    drag.rOff = (info.el.getBoundingClientRect().bottom - pressSt.y) / ppm();
  } else if (info.type === 'card') {
    info.el.classList.add('dragging-src');
    drag.float = el('div', { class: 'float-card', text: info.task.title || '(sin título)' });
    document.body.append(drag.float);
    drag.grab = 0;
    const dur = info.task.duration || 60;
    drag.ghost = el('div', { class: 'ev task ghost', style: { left: '2px', width: 'calc(100% - 6px)', height: dur * ppm() - 1 + 'px' } },
      el('div', { class: 't', text: info.task.title }), el('div', { class: 's' }));
  } else if (info.type === 'create') {
    drag.box = el('div', { class: 'sel-box' });
    info.col.append(drag.box);
  }
  drag.scrollTimer = setInterval(autoScroll, 30);
  moveDrag(e);
}

function autoScroll() {
  if (!drag) return;
  const sc = $('#cal-scroll'); const r = sc.getBoundingClientRect();
  if (drag.x < r.left || drag.x > r.right) return;
  // solo cuando el dedo/ratón ya está dentro del calendario (al arrastrar desde la bandeja de abajo no debe desplazarse solo)
  if (!drag.inCal) return;
  const edge = 36;
  if (drag.y < r.top + edge && drag.y > r.top - 40) sc.scrollTop -= 10;
  else if (drag.y > r.bottom - edge && drag.y < r.bottom + 40) sc.scrollTop += 10;
  else return;
  moveDrag({ clientX: drag.x, clientY: drag.y });
}

function colAt(x, y) {
  const elx = document.elementFromPoint(x, y);
  return elx?.closest?.('.day-col') || null;
}
function minAt(col, y) { return (y - col.getBoundingClientRect().top) / ppm() + dayStartMin(); }

function moveDrag(e) {
  drag.x = e.clientX; drag.y = e.clientY;
  const t = drag.task;
  if (drag.type === 'resize') {
    const col = drag.el.parentElement;
    const end = Math.max(drag.start + SNAP, snap(minAt(col, e.clientY) + (drag.rOff || 0)));
    drag.duration = Math.min(end, 1440) - drag.start;
    drag.el.style.height = drag.duration * ppm() - 1 + 'px';
    drag.el.querySelector('.s').textContent = `${t.start}–${min2hm(drag.start + drag.duration)} · ${fmtDur(drag.duration)}`;
    return;
  }
  if (drag.type === 'create') {
    const a = snap(minAt(drag.col, pressSt.y) - SNAP / 2), b = snap(minAt(drag.col, e.clientY) + SNAP / 2);
    drag.s = Math.max(dayStartMin(), Math.min(a, b)); drag.e = Math.min(dayEndMin(), Math.max(a + SNAP, b));
    Object.assign(drag.box.style, { top: (drag.s - dayStartMin()) * ppm() + 'px', height: (drag.e - drag.s) * ppm() + 'px' });
    drag.box.textContent = `${min2hm(drag.s)}–${min2hm(drag.e)}`;
    return;
  }
  if (drag.float) { drag.float.style.left = e.clientX + 12 + 'px'; drag.float.style.top = e.clientY + 8 + 'px'; }
  // sobre el calendario
  const col = colAt(e.clientX, e.clientY);
  document.querySelectorAll('.kcol.over').forEach((k) => k.classList.remove('over'));
  drag.dropLine?.remove();
  if (col) drag.inCal = true;
  if (col && drag.ghost) {
    const dur = t.duration || 60;
    let m = snap(minAt(col, e.clientY) - (drag.type === 'card' ? Math.min(dur, 60) / 2 : drag.grab));
    m = Math.max(0, Math.min(1440 - dur, m));
    drag.target = { date: col.dataset.date, start: min2hm(m) };
    if (drag.ghost.parentElement !== col) col.append(drag.ghost);
    drag.ghost.style.top = (m - dayStartMin()) * ppm() + 'px';
    drag.ghost.querySelector('.s').textContent = `${fmtDay(col.dataset.date)} · ${min2hm(m)}–${min2hm(m + dur)}`;
    if (drag.float) drag.float.style.display = 'none';
    return;
  }
  drag.ghost?.remove();
  drag.target = null;
  if (drag.float) drag.float.style.display = '';
  // sobre el tablero de prioridades
  if (drag.type === 'card') {
    const k = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.kcol');
    if (k) {
      k.classList.add('over');
      const list = k.querySelector('.kcol-list');
      const cards = [...list.querySelectorAll('.card')].filter((c) => c.dataset.id !== t.id);
      let idx = cards.findIndex((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      if (idx < 0) idx = cards.length;
      drag.dropLine = el('div', { class: 'drop-line' });
      if (cards[idx]) list.insertBefore(drag.dropLine, cards[idx]); else list.append(drag.dropLine);
      drag.kTarget = { prio: k.dataset.prio, before: cards[idx]?.dataset.id, after: cards[idx - 1]?.dataset.id };
    } else drag.kTarget = null;
  }
}

function cleanupDrag() {
  clearInterval(drag.scrollTimer);
  drag.ghost?.remove(); drag.float?.remove(); drag.box?.remove(); drag.dropLine?.remove();
  drag.el?.classList.remove('dragging', 'dragging-src', 'lifted');
  document.querySelectorAll('.kcol.over').forEach((k) => k.classList.remove('over'));
  document.body.classList.remove('is-dragging');
  suppressClick = true; setTimeout(() => { suppressClick = false; }, 50);
  dragEndedAt = Date.now();
}
function abortDrag() { cleanupDrag(); drag = null; render(); }

function endDrag() {
  const d = drag; cleanupDrag(); drag = null;
  if (d.type === 'resize' && d.work) { if (d.duration && d.duration !== d.task.duration) workSetHours(d.work, d.work.start, min2hm(Math.min(1440, hm2min(d.work.start) + d.duration))); else render(); return; }
  if (d.type === 'resize') { if (d.duration) upsertTask({ id: d.task.id, duration: d.duration }); else render(); return; }
  if (d.target && d.work) { if (d.target.date === d.work.date && d.target.start === d.work.start) render(); else workMove(d.work, d.target.date, d.target.start); return; }
  if (d.type === 'create') { if (d.e > d.s) taskModal(null, { date: d.col.dataset.date, start: min2hm(d.s), duration: d.e - d.s }); return; }
  if (d.target && d.event) {
    const st = parseYMD(d.target.date); st.setMinutes(hm2min(d.target.start));
    if (st.getTime() === d.event.start.getTime()) { render(); return; }
    moveEvent(d.event, st, new Date(st.getTime() + (d.event.end - d.event.start)));
    return;
  }
  if (d.target) { upsertTask({ id: d.task.id, ...d.target }); toast(`“${d.task.title}” → ${fmtDay(d.target.date)} ${d.target.start}`); return; }
  if (d.kTarget) {
    const ord = (id) => state.tasks[id]?.order || 0;
    const { before, after, prio } = d.kTarget;
    let order;
    if (before && after) order = (ord(before) + ord(after)) / 2;
    else if (before) order = ord(before) - 1000;
    else if (after) order = ord(after) + 1000;
    else order = Date.now();
    upsertTask({ id: d.task.id, priority: prio, order });
    return;
  }
  render();
}

// Un toque/clic en un hueco vacío → «Nueva tarea» a esa hora. Con ratón, arrastrar elige además la duración.
let slotDown = null, lastScrollAt = 0;
$('#cal-scroll').addEventListener('scroll', () => { lastScrollAt = Date.now(); }, { passive: true });
$('#cal-grid').addEventListener('pointerdown', (e) => {
  slotDown = null;
  const col = e.target.closest('.day-col');
  if (!col || e.target !== col || moveMode) return;
  lastPointerType = e.pointerType;
  // si el calendario venía desplazándose (inercia), este toque solo lo frena: no crear nada
  slotDown = { x: e.clientX, y: e.clientY, t: Date.now(), col, scrolling: Date.now() - lastScrollAt < 150 };
  if (e.pointerType === 'mouse' && e.button === 0) press(e, { type: 'create', col });
});
$('#cal-grid').addEventListener('pointerup', (e) => {
  const d = slotDown; slotDown = null;
  if (!d || moveMode || drag || d.scrolling || !d.col.isConnected) return;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10 || Date.now() - d.t > 700) return; // desplazamiento o pulsación larga
  if (Date.now() - dragEndedAt < 300) return;
  newTaskAt(d.col, d.y);
});
$('#cal-grid').addEventListener('pointercancel', () => { slotDown = null; });
function newTaskAt(col, y) {
  const m = Math.floor(minAt(col, y) / 30) * 30;
  taskModal(null, { date: col.dataset.date, start: min2hm(Math.max(0, Math.min(1380, m))), duration: 60 });
}

// ======================================================================
// Acciones
// ======================================================================
function toggleDone(t) {
  const done = !t.done;
  // google.gDone = estado que tiene Google Tasks; si no coincide con «done», queda pendiente de enviar
  upsertTask({ id: t.id, done, doneAt: done ? Date.now() : null, ...(t.google ? { google: { ...t.google, gDone: t.google.gDone ?? !!t.done } } : {}) });
  if (t.google) pushGoogleDone(t.id);
}
/** Tareas de Google Tasks cuyo «hecha» aún no ha llegado a Google. */
const gPending = () => { let gone; try { gone = new Set(JSON.parse(localStorage.getItem('cfs.gtStatus'))?.missing || []); } catch { gone = new Set(); } return liveTasks().filter((t) => t.google && !gone.has(t.google.taskId) && (t.google.gDone === undefined ? t.done : !!t.done !== !!t.google.gDone)); };
/** Envía a Google Tasks el estado hecha/pendiente de una tarea. Si no puede ahora, queda pendiente y se reintenta al sincronizar. */
async function pushGoogleDone(id) {
  const t = state.tasks[id];
  if (!t?.google || t.deleted || !getClientId() || !G.hasEverSignedIn()) return;
  const done = !!t.done;
  try {
    const r = await G.setTaskCompleted(t.google.listId, t.google.taskId, done);
    const cur = state.tasks[id];
    if (!cur || cur.deleted || !!cur.done !== done) return; // la cambiaste otra vez mientras tanto: ya se enviará
    state.tasks[id] = { ...cur, google: { ...cur.google, gDone: done, updated: r?.updated || cur.google.updated }, updatedAt: Date.now() };
    save();
  } catch (e) {
    setSync('pending', `${gPending().length} tarea(s) sin pasar a Google Tasks: pulsa para sincronizar`);
    toast(/sesi|popup|login|token/i.test(e.message) ? 'Sin conexión con Google ahora mismo: se marcará en Google Tasks al sincronizar (botón de arriba).' : `Google Tasks no respondió (${e.message}). Se marcará al sincronizar.`, 6000);
  }
}

/** Busca el próximo hueco libre de `duration` minutos. */
function findSlot(duration, excludeId) {
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const horizon = 60;
  const fe = calEvents(from, addDays(from, horizon + 1));
  const ps = hm2min(state.settings.planStart || '08:00'), pe = hm2min(state.settings.planEnd || '21:00');
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  for (let i = 0; i <= horizon; i++) {
    const ds = toYMD(addDays(from, i));
    const busy = itemsForDay(ds, fe).timed.filter((it) => !(it.task && it.task.id === excludeId)).map((it) => [it.s, it.e]).sort((a, b) => a[0] - b[0]);
    let cur = i === 0 ? Math.max(ps, Math.ceil((nowMin + 5) / SNAP) * SNAP) : ps;
    for (const [s, e] of busy) {
      if (s - cur >= duration) break;
      if (e > cur) cur = Math.ceil(e / SNAP) * SNAP;
    }
    if (cur + duration <= pe) return { date: ds, start: min2hm(cur) };
  }
  return null;
}


// ======================================================================
// Sugerir huecos: mover tareas que se solapan o que sobrecargan un día
// ======================================================================
const SUG_DAYS = 21;
const ovl = (a, b) => a[0] < b[1] && b[0] < a[1];
/** Devuelve {list:[{task, from, to, reason}], stuck:[{task, reason}]} */
function computeSuggestions() {
  const now = new Date(), today = toYMD(now), nowMin = now.getHours() * 60 + now.getMinutes();
  const from = new Date(now); from.setHours(0, 0, 0, 0);
  const fe = calEvents(from, addDays(from, SUG_DAYS + 1));
  const ps = hm2min(state.settings.planStart || '08:00'), pe = hm2min(state.settings.planEnd || '21:00');
  const maxDay = Math.round((state.settings.maxTaskHours ?? 4) * 60);
  const last = toYMD(addDays(from, SUG_DAYS));
  const movable = (t) => isScheduled(t) && !t.done && !isBlock(t) && t.date >= today && t.date <= last && !(t.date === today && hm2min(t.start) < nowMin);
  const moving = new Map();   // id -> {date, start}
  const placed = {};          // date -> [[s,e]] de las propuestas
  const out = [], stuck = [];
  const dayCache = {};
  const items = (ds) => (dayCache[ds] ||= itemsForDay(ds, fe).timed);
  // ocupación de un día sin las tareas que se van a mover, más lo ya propuesto
  const busyOf = (ds, exceptId) => [
    ...items(ds).filter((it) => !(it.task && (it.task.id === exceptId || moving.has(it.task.id)))).map((it) => [it.s, it.e]),
    ...(placed[ds] || []),
  ].sort((a, b) => a[0] - b[0]);
  const taskLoad = (ds) => items(ds).filter((it) => it.task && !isBlock(it.task) && !it.task.done && !moving.has(it.task.id)).reduce((a, it) => a + (it.e - it.s), 0) + (placed[ds] || []).filter((x) => x.task).reduce((a, x) => a + (x[1] - x[0]), 0);
  function slotFor(t, firstDay, { checkLoad = false } = {}) {
    const dur = t.duration || 60;
    const lim = t.due && t.due < last ? t.due : last;
    for (let d = parseYMD(firstDay); toYMD(d) <= lim; d = addDays(d, 1)) {
      const ds = toYMD(d);
      if (checkLoad && taskLoad(ds) + dur > maxDay) continue;
      let cur = ds === today ? Math.max(ps, Math.ceil((nowMin + 5) / SNAP) * SNAP) : ps;
      for (const [b0, b1] of busyOf(ds, t.id)) {
        if (b0 - cur >= dur) break;
        if (b1 > cur) cur = Math.ceil(b1 / SNAP) * SNAP;
      }
      if (cur + dur <= pe) return { date: ds, start: min2hm(cur) };
    }
    return null;
  }
  function propose(t, reason, opts) {
    const to = slotFor(t, opts?.firstDay || t.date, opts);
    if (!to) { stuck.push({ task: t, reason: reason + (t.due ? ' · sin hueco antes de su fecha límite' : ' · sin hueco libre en 3 semanas') }); return; }
    moving.set(t.id, to);
    const iv = [hm2min(to.start), hm2min(to.start) + (t.duration || 60)]; iv.task = true;
    (placed[to.date] ||= []).push(iv);
    out.push({ task: t, from: { date: t.date, start: t.start }, to, reason });
  }
  const tasks = liveTasks().filter(movable).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start) || PRIO_RANK[a.priority || ''] - PRIO_RANK[b.priority || '']);
  // 1) solapes
  for (const t of tasks) {
    if (moving.has(t.id)) continue;
    const iv = [hm2min(t.start), hm2min(t.start) + (t.duration || 60)];
    const hit = items(t.date).find((it) => it.task?.id !== t.id && !(it.task && moving.has(it.task.id)) && ovl(iv, [it.s, it.e])
      // entre dos tareas, se mueve la de menor prioridad (o la que va después)
      && !(it.task && !isBlock(it.task) && (PRIO_RANK[it.task.priority || ''] > PRIO_RANK[t.priority || ''] || (PRIO_RANK[it.task.priority || ''] === PRIO_RANK[t.priority || ''] && hm2min(it.task.start) > iv[0]))));
    if (!hit) continue;
    const what = hit.task ? (isBlock(hit.task) ? 'el bloqueo' : isProj(hit.task) ? 'el bloque' : 'la tarea') : hit.type === 'trabajo' ? 'el trabajo' : 'la cita';
    propose(t, `choca con ${what} «${hit.title}»`);
  }
  // 2) días sobrecargados
  if (maxDay > 0) for (let d = new Date(from); toYMD(d) <= last; d = addDays(d, 1)) {
    const ds = toYMD(d);
    let load = taskLoad(ds);
    if (load <= maxDay) continue;
    const cands = tasks.filter((t) => t.date === ds && !moving.has(t.id))
      .sort((a, b) => PRIO_RANK[b.priority || ''] - PRIO_RANK[a.priority || ''] || hm2min(b.start) - hm2min(a.start));
    for (const t of cands) {
      if (load <= maxDay) break;
      if (t.priority === 'alta') continue; // lo importante se queda
      const before = load;
      propose(t, `día con ${fmtDur(before)} de tareas (máx. ${fmtDur(maxDay)})`, { firstDay: toYMD(addDays(d, 1)), checkLoad: true });
      if (moving.has(t.id)) load -= t.duration || 60;
    }
  }
  return { list: out, stuck };
}

let lastSug = { list: [], stuck: [] };
function updateSuggestBtns() {
  lastSug = computeSuggestions();
  const n = lastSug.list.length;
  for (const b of document.querySelectorAll('.sug-btn')) { b.hidden = !n && !lastSug.stuck.length; b.querySelector('.n').textContent = n || '!'; }
}

function suggestModal() {
  const { list, stuck } = computeSuggestions();
  if (!list.length && !stuck.length) return openModal('Sugerencias', [el('div', { text: '✓ No hay solapes ni días sobrecargados en las próximas 3 semanas.' })], [el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal })]);
  const rows = list.map((sg) => { const cb = el('input', { type: 'checkbox' }); cb.checked = true; return { sg, cb }; });
  const nm = (t) => (isProj(t) ? '◆ ' + projName(t) + (t.title ? ' · ' + t.title : '') : t.title);
  openModal(`🪄 Sugerencias (${list.length})`, [
    el('div', { class: 'muted', text: `Te propongo mover estas ${list.length === 1 ? 'tarea' : 'tareas'} al hueco libre más cercano (sin pasar su fecha límite). Desmarca las que prefieras dejar.` }),
    el('div', { class: 'glist sug-list' }, rows.map(({ sg, cb }) => el('label', { class: 'sug-row' }, cb, el('div', {},
      el('b', { text: nm(sg.task) }),
      el('div', { class: 'sug-move' }, el('span', { class: 'old', text: `${fmtDay(sg.from.date)} ${sg.from.start}` }), ' → ', el('span', { class: 'new', text: `${fmtDay(sg.to.date)} ${sg.to.start}` })),
      el('div', { class: 'muted', text: sg.reason }))))),
    stuck.length ? el('div', { class: 'section' }, el('h3', { text: 'Sin hueco' }), stuck.map((x) => el('div', { class: 'err', text: `${nm(x.task)} (${fmtDay(x.task.date)} ${x.task.start}): ${x.reason}` }))) : null,
    el('div', { class: 'muted', text: `Límite: ${fmtDur(Math.round((state.settings.maxTaskHours ?? 4) * 60))} de tareas al día y horario ${state.settings.planStart || '08:00'}–${state.settings.planEnd || '21:00'} (Ajustes → Horario).` }),
  ], [
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    list.length ? el('button', { type: 'submit', class: 'btn primary', text: 'Aplicar' }) : null,
  ], () => {
    const sel = rows.filter((r) => r.cb.checked);
    for (const { sg } of sel) upsertTask({ id: sg.task.id, date: sg.to.date, start: sg.to.start });
    closeModal();
    toast(sel.length ? `✓ ${sel.length} ${sel.length === 1 ? 'tarea movida' : 'tareas movidas'}` : 'Sin cambios');
  });
}

// ======================================================================
// Modales
// ======================================================================
const modal = $('#modal'), mform = $('#modal-form');
let onSubmit = null;
mform.noValidate = true; // iOS bloquea en silencio el envío si un campo no pasa su validación
mform.addEventListener('submit', (e) => { e.preventDefault(); onSubmit?.(); });
function openModal(title, body, foot, submit, { sheet = false } = {}) {
  onSubmit = submit;
  modal.classList.toggle('sheet', sheet);
  modalOpenedAt = Date.now();
  mform.replaceChildren(
    el('div', { class: 'm-head' }, el('h2', { text: title }), el('button', { type: 'button', class: 'btn icon', 'aria-label': 'Cerrar', text: '×', onclick: closeModal })),
    el('div', { class: 'm-body' }, body), el('div', { class: 'm-foot' }, foot));
  if (!modal.open) modal.showModal();
}
function closeModal() { modal.close(); onSubmit = null; }
let modalOpenedAt = 0, lastPointerDownAt = 0;
document.addEventListener('pointerdown', () => { lastPointerDownAt = Date.now(); }, true);
// «Click fantasma»: si la ventana se abrió al levantar el dedo, el click de ese mismo toque llega después
// y caería sobre lo que haya debajo en la ventana nueva. Se ignora todo click cuyo toque empezó antes de abrirla.
modal.addEventListener('click', (e) => { if (e.detail > 0 && lastPointerDownAt < modalOpenedAt) { e.stopPropagation(); e.preventDefault(); } }, true);
// tocar fuera cierra, salvo justo al abrir (p. ej. el 2.º clic de un doble clic en un hueco)
modal.addEventListener('click', (e) => { if (e.target === modal && Date.now() - modalOpenedAt > 500) closeModal(); });
const field = (label, input) => el(input.matches?.('input,select,textarea') ? 'label' : 'div', { class: 'field' }, el('span', { text: label }), input);

function seg(options, value, onPick) {
  const wrap = el('div', { class: 'seg' });
  const draw = (v) => wrap.replaceChildren(...options.map((o) => el('button', { type: 'button', class: o.id === v ? 'on' : '', text: o.label, onclick: () => { value = o.id; draw(o.id); onPick(o.id); } })));
  draw(value);
  return wrap;
}

function durationSelect(value) {
  const s = el('select', {});
  const vals = new Set([15, 30, 45, 60, 75, 90, 105, 120, 150, 180, 210, 240, 300, 360, 420, 480, value]);
  for (const v of [...vals].sort((a, b) => a - b)) s.append(el('option', { value: v, text: fmtDur(v) }));
  s.value = value;
  return s;
}

function taskModal(t, preset = {}) {
  const isNew = !t;
  const d = { title: '', notes: '', date: '', start: '', duration: 60, priority: '', category: '', due: '', done: false, kind: 'task', projectId: '', ...(t || {}), ...preset };
  let kind = ['block', 'project'].includes(d.kind) ? d.kind : 'task';
  const projects = liveProjects();
  const title = el('input', { class: 'title-input', value: kind === 'project' && d.title === projName(d) ? '' : d.title, required: true });
  const notes = el('textarea', { placeholder: 'Notas' }); notes.value = d.notes || '';
  const date = el('input', { type: 'date', value: d.date || '' });
  const start = el('input', { type: 'time', value: d.start || '' });
  const dur = durationSelect(d.duration || 60);
  const due = el('input', { type: 'date', value: d.due || '' });
  const done = el('input', { type: 'checkbox' }); done.checked = !!d.done;
  let prio = d.priority || '', cat = d.category || '';
  const projOpts = (withNone) => [...(withNone ? [el('option', { value: '', text: '— Ninguno —' })] : []), ...projects.map((p) => el('option', { value: p.id, text: p.name }))];
  const taskProj = el('select', {}, ...projOpts(true)); taskProj.value = kind === 'task' ? d.projectId || '' : '';
  const blockProj = el('select', {}, ...projOpts(false)); if (kind === 'project' && d.projectId) blockProj.value = d.projectId;
  const repeat = el('input', { type: 'checkbox' });
  const weeks = el('input', { type: 'number', min: 2, max: 52, value: 8, style: { width: '76px' } });
  const repeatRow = el('div', { class: 'row2' }, el('label', { class: 'chk', style: { color: 'var(--text)' } }, repeat, ' Repetir cada semana'), field('Durante (semanas)', weeks));
  const slotBtn = el('button', { type: 'button', class: 'btn small', text: '⚡ Próximo hueco libre', onclick: () => {
    const s = findSlot(+dur.value, t?.id);
    if (!s) return toast('No hay huecos en los próximos 60 días');
    date.value = s.date; start.value = s.start; toast(`Hueco: ${fmtDay(s.date)} ${s.start}`);
  } });
  const unBtn = el('button', { type: 'button', class: 'btn small', text: 'Quitar del calendario', onclick: () => { date.value = ''; start.value = ''; } });
  const errBox = el('div', { class: 'err' });
  const hint = el('div', { class: 'muted' });
  const classif = el('div', { class: 'section' });
  const projSection = el('div', { class: 'section' }, el('h3', { text: 'Proyecto' }),
    projects.length ? field('¿Para qué proyecto?', blockProj) : el('div', { class: 'muted', text: 'Aún no tienes proyectos: créalos en la pestaña «Proyectos».' }),
    isNew ? repeatRow : null);
  const titles = { task: ['Nueva tarea', 'Editar tarea'], block: ['Nuevo bloqueo de agenda', 'Editar bloqueo'], project: ['Nuevo bloque de proyecto', 'Editar bloque de proyecto'] };
  const applyKind = () => {
    classif.hidden = kind !== 'task'; unBtn.hidden = kind !== 'task'; projSection.hidden = kind !== 'project'; slotBtn.hidden = false;
    title.placeholder = { task: 'Título de la tarea', block: 'Motivo (p. ej. Llevar a Luna al cole)', project: 'Qué harás (opcional, p. ej. Revisar cartera)' }[kind];
    hint.textContent = { task: '', block: 'Un bloqueo reserva ese tiempo (p. ej. llevar a Luna al cole): no es una tarea, no sale en Pendientes y cuenta como ocupado.', project: 'Tiempo reservado para un proyecto: cuenta para su objetivo semanal y en los informes.' }[kind];
    const h2 = $('#modal h2'); if (h2) h2.textContent = titles[kind][isNew ? 0 : 1];
    if (kind !== 'task' && !date.value) { const n = new Date(); date.value = toYMD(n); start.value = start.value || min2hm(Math.min(1380, (n.getHours() + 1) * 60)); }
  };
  classif.append(el('h3', { text: 'Clasificación' }),
    field('Prioridad', seg(PRIORITIES, prio, (v) => { prio = v; })),
    field('Categoría', seg([...CATEGORIES.map((c) => ({ id: c, label: c })), { id: '', label: 'Ninguna' }], cat, (v) => { cat = v; })),
    projects.length ? field('Proyecto (opcional: su tiempo cuenta para el proyecto)', taskProj) : null,
    el('div', { class: 'row2' }, field('Fecha límite', due), el('label', { class: 'chk', style: { alignSelf: 'end', paddingBottom: '8px' } }, done, ' Hecha')));
  const kindSeg = seg([{ id: 'task', label: '☐ Tarea' }, { id: 'block', label: '🔒 Bloqueo' }, { id: 'project', label: '◆ Proyecto' }, ...(isNew ? [{ id: 'work', label: '💼 Trabajo' }] : [])], kind, (v) => {
    if (v === 'work') { workModal(null, { date: date.value || undefined, start: date.value && start.value ? start.value : undefined }); return; }
    kind = v; applyKind();
  });
  const body = [
    kindSeg, hint, title,
    projSection,
    el('div', { class: 'section' }, el('h3', { text: 'Programación' }),
      el('div', { class: 'row3' }, field('Día', date), field('Hora inicio', start), field('Duración', dur)),
      el('div', { class: 'seg' }, slotBtn, unBtn)),
    errBox,
    classif,
    field('Notas', notes),
    t?.google ? el('div', { class: 'muted', text: 'Importada de Google Tasks. Al marcarla como hecha se completa también allí.' }) : null,
  ];
  const what = () => ({ task: 'esta tarea', block: 'este bloqueo', project: 'este bloque' }[kind]);
  const foot = [
    !isNew ? el('div', { class: 'left' }, el('button', { type: 'button', class: 'btn danger', text: 'Eliminar', onclick: () => { if (confirm(`¿Eliminar ${what()}?`)) { deleteTask(t.id); closeModal(); toast('Eliminado'); } } })) : null,
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Guardar' }),
  ];
  openModal(titles[kind][isNew ? 0 : 1], body, foot, () => {
    let st = start.value, dt = date.value;
    if (kind !== 'project' && !title.value.trim()) { title.focus(); errBox.textContent = 'Escribe un título.'; return; }
    if (kind !== 'task' && (!dt || !st)) { errBox.textContent = 'Necesita día y hora.'; return; }
    if (kind === 'project' && !blockProj.value) { errBox.textContent = 'Primero crea un proyecto en la pestaña «Proyectos».'; return; }
    if (dt && !st) st = '09:00';
    if (!dt) st = '';
    const wasDone = !!t?.done;
    let saved;
    if (kind === 'block') saved = upsertTask({ id: t?.id, kind: 'block', title: title.value.trim(), notes: notes.value, date: dt, start: st, duration: +dur.value, priority: '', category: '', due: '', done: false, projectId: '' });
    else if (kind === 'project') {
      const base = { kind: 'project', projectId: blockProj.value, title: title.value.trim(), notes: notes.value, start: st, duration: +dur.value, priority: '', category: '', due: '', done: false };
      if (isNew && repeat.checked) {
        const n = Math.max(2, Math.min(52, +weeks.value || 8)), groupId = uid();
        for (let i = 0; i < n; i++) saved = upsertTask({ ...base, groupId, date: toYMD(addDays(parseYMD(dt), 7 * i)) });
        toast(`${n} bloques creados (uno por semana)`);
      } else saved = upsertTask({ id: t?.id, ...base, date: dt });
    } else saved = upsertTask({ id: t?.id, kind: 'task', title: title.value.trim(), notes: notes.value, date: dt || null, start: st || null, duration: +dur.value, priority: prio, category: cat, due: due.value, done: done.checked, doneAt: done.checked ? (t?.doneAt || Date.now()) : null, projectId: taskProj.value || '' });
    if (saved.google && wasDone !== done.checked) {
      if (saved.google.gDone === undefined) state.tasks[saved.id] = { ...saved, google: { ...saved.google, gDone: wasDone } };
      pushGoogleDone(saved.id);
    }
    closeModal();
    if (dt && st && tab === 'week') goTo(parseYMD(dt));
  });
  applyKind();
  if (preset.focusSchedule) setTimeout(() => date.focus(), 50); else if (isNew && kind !== 'project') setTimeout(() => title.focus(), 50);
}

const CAT_LABEL = { trabajo: 'Trabajo · programación anual', familia: 'Luna / familia', personal: 'Personal', festivo: 'Festivo', 'trabajo-off': 'Trabajo quitado a mano', task: 'Tarea', vac: 'Calendario de vacaciones', vacap: 'Calendario de vacaciones', vacfest: 'Calendario de vacaciones' };
const endHM = (e) => (e >= 1440 ? '24:00' : min2hm(e));

/** Detalle de un evento del calendario (iCloud, trabajo, festivo) o de una tarea. */
function detailSheet(it) {
  if (it.task) return taskSheet(it.task.id);
  const f = it.ref || {};
  const when = it.allDay || it.s == null ? `${fmtDayLong(it.date)} · todo el día` : `${fmtDayLong(it.date)} · ${min2hm(it.s)}–${endHM(it.e)}`;
  const body = [
    el('div', { class: 'sheet-cat' }, el('i', { class: `sw ${it.type}` }), (CAT_LABEL[it.type] || '') + (f.feed ? ` · calendario «${f.feed}»` : '')),
    el('div', { class: 'sheet-when', text: when }),
  ];
  if (it.type === 'trabajo') {
    if (f.detail) body.push(el('div', {}, el('b', { text: 'Equipo: ' }), f.detail));
    if (f.trip) body.push(el('div', { text: `Viaje de ${f.tripDays} días (día ${f.tripDay} de ${f.tripDays})` }));
    if (f.manual) body.push(el('div', { class: 'manual-tag', text: manualTag(f) + (f.manual.note ? ` · ${f.manual.note}` : '') }));
    if (f.manual?.conflict) body.push(el('div', { class: 'err', text: `⚠︎ El Excel nuevo dice otra cosa para este día: ${f.manual.conflict}` }));
  }
  if (it.type === 'trabajo-off') {
    const w = f.off, ed = state.workEdits[dayEditId(it.date)];
    body.push(el('div', { text: `Según el Excel: ${w.title} ${w.start}–${w.end}${w.detail ? ' · ' + w.detail : ''}` }),
      el('div', { class: 'manual-tag', text: '✎ Quitado a mano: no cuenta como ocupado ni para los solapes.' + (ed?.note ? ' · ' + ed.note : '') }));
    if (ed?.conflict) body.push(el('div', { class: 'err', text: `⚠︎ El Excel nuevo dice otra cosa para este día: ${ed.conflict}` }));
  }
  if (f.location) body.push(el('div', {}, '📍 ', f.location));
  if (f.description) body.push(el('div', { class: 'sheet-desc', text: f.description }));
  if (f.url && /^https:\/\//i.test(f.url)) body.push(el('a', { href: f.url, target: '_blank', rel: 'noopener', text: '🔗 Abrir enlace' }));
  if (f.recurring) body.push(el('div', { class: 'muted', text: '↻ Evento que se repite' }));
  const cs = conflicts.filter((c) => c.work.id === f.id || c.other.id === f.id);
  for (const c of cs) {
    const o = c.work.id === f.id ? c.other : { title: c.work.title, start: null };
    body.push(el('div', { class: 'err', text: `⚠︎ Coincide con «${o.title}»${o.start ? ` (${hmOf(o.start)}–${hmOf(o.end)})` : ` (${c.work.start}–${c.work.end})`}` }));
  }
  if (f.feed && caldavOn() && f.uid) {
    const shift = (ms) => { closeModal(); moveEvent(f, new Date(f.start.getTime() + ms), new Date(f.end.getTime() + ms)); };
    const act = (label, fn, cls = '') => el('button', { type: 'button', class: `btn ${cls}`, text: label, onclick: fn });
    body.push(el('div', { class: 'sheet-actions' },
      act('⇄ Mover: tocar nuevo hueco', () => { closeModal(); enterMoveMode(null, f); }, 'primary'),
      el('div', { class: 'sheet-row' }, act('◀ Día antes', () => shift(-864e5)), act('Día después ▶', () => shift(864e5))),
      f.allDay ? null : el('div', { class: 'sheet-row' }, act('− 15 min', () => shift(-9e5)), act('+ 15 min', () => shift(9e5)), act('− 1 h', () => shift(-36e5)), act('+ 1 h', () => shift(36e5)))));
    body.push(el('div', { class: 'muted', text: (f.recurring || f.recurrenceId || f.occ ? 'Se repite: solo se moverá este día. ' : '') + 'El cambio se guarda en tu calendario de iCloud. También puedes mantenerlo pulsado y arrastrarlo.' }));
    if (f.pending) body.push(el('div', { class: 'muted', text: '⏳ Movido hace poco: iCloud tarda unos minutos en publicar el cambio.' }));
  } else if (f.feed) {
    body.push(el('div', { class: 'muted', text: 'Para moverlo desde aquí, activa «Mover eventos de iCloud» en Ajustes.' }));
  }
  if (it.type === 'trabajo') {
    const act = (label, fn, cls = '') => el('button', { type: 'button', class: `btn ${cls}`, text: label, onclick: fn });
    const shiftH = (min) => { closeModal(); workSetHours(f, min2hm(Math.max(0, hm2min(f.start) + min)), min2hm(Math.min(1440, hm2min(f.end) + min))); };
    body.push(el('div', { class: 'sheet-actions' },
      el('div', { class: 'sheet-row' },
        act('🕘 Cambiar horario', () => { closeModal(); workHoursModal(f); }, 'primary'),
        act(f.manual?.op === 'add' ? '🗑 Quitar este día' : '✕ Ya no trabajo este día', () => { closeModal(); workRemove(f); }, 'danger')),
      el('div', { class: 'sheet-row' }, act('− 1 h', () => shiftH(-60)), act('+ 1 h', () => shiftH(60)), act('⇄ Mover a otro día', () => { closeModal(); enterWorkMove(f); })),
      f.manual?.op === 'change' ? act(`↺ Volver al horario del Excel (${f.orig.start}–${f.orig.end})`, () => { closeModal(); workRestore(f.date); }) : null,
      f.manual?.op === 'add' ? act(f.manual.group ? '✎ Editar viaje' : '✎ Editar', () => { closeModal(); workModal(f.manual); }) : null));
    body.push(el('div', { class: 'muted', text: f.manual ? 'Cambio a mano: se mantiene aunque importes otra programación, y se quita solo cuando el Excel ya lo recoja.' : 'Viene de la programación anual (Excel). Si te han dicho otra cosa, cámbialo aquí: queda marcado ✎ y el Excel no lo pisa. También puedes arrastrarlo o estirarlo desde el borde.' }));
  }
  if (it.type === 'trabajo-off') body.push(el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn primary', text: '↺ Volver a ponerlo (trabajo según el Excel)', onclick: () => { closeModal(); workRestore(it.date); } })));
  if (f.vac) body.push(el('div', { class: 'muted', text: 'Viene de tu calendario de vacaciones (se cambia allí y se vuelve a importar). Solo se cruza con el trabajo: si te programan trabajo este día, sale en los avisos de solapes.' }));
  openModal(it.title, body, [
    !['festivo', 'trabajo-off'].includes(it.type) ? el('button', { type: 'button', class: 'btn', text: '+ Tarea relacionada', onclick: () => taskModal(null, { title: it.title, due: it.date }) }) : null,
    el('button', { type: 'button', class: 'btn primary', text: 'Cerrar', onclick: closeModal }),
  ], null, { sheet: true });
}

/** Detalle de una tarea con acciones rápidas (pensado para el móvil). */
function taskSheet(id) {
  const t = state.tasks[id];
  if (!t || t.deleted) return closeModal();
  const sched = isScheduled(t);
  const act = (label, fn, cls = '') => el('button', { type: 'button', class: `btn ${cls}`, text: label, onclick: fn });
  const upd = (patch, msg) => { upsertTask({ id, ...patch }); if (msg) toast(msg); taskSheet(id); };
  const shiftDay = (n) => { const d = toYMD(addDays(parseYMD(t.date), n)); upd({ date: d }, `→ ${fmtDay(d)}`); if (tab === 'week') goTo(parseYMD(d)); };
  const meta = [];
  if (t.priority) meta.push(el('span', { class: 'tag', text: 'Prioridad ' + t.priority }));
  if (t.category) meta.push(el('span', { class: `tag cat-${t.category}`, text: t.category }));
  if (t.due) meta.push(el('span', { class: 'tag', text: 'Fecha límite: ' + fmtDay(t.due) }));
  if (t.google) meta.push(el('span', { class: 'tag', text: 'Google Tasks' }));
  const blkKind = isBlock(t), prjKind = isProj(t), reserve = blkKind || prjKind;
  if (!prjKind && projOf(t) && !projOf(t).deleted) meta.unshift(el('span', { class: 'tag', text: '◆ ' + projName(t) }));
  const groupLeft = prjKind && t.groupId ? liveTasks().filter((x) => x.groupId === t.groupId && x.date >= t.date).length : 0;
  const body = [
    el('div', { class: 'sheet-cat' }, prjKind ? el('i', { class: 'sw proj', style: { '--pc': projColor(projOf(t)) } }) : el('i', { class: `sw ${blkKind ? 'block' : t.done ? 'done' : 'task'}` }), blkKind ? '🔒 Bloqueo de agenda' : prjKind ? `◆ Tiempo de proyecto «${projName(t)}»` : t.done ? 'Tarea hecha' : 'Tarea pendiente'),
    el('div', { class: 'sheet-when', text: sched ? `${fmtDayLong(t.date)} · ${t.start}–${endHM(hm2min(t.start) + (t.duration || 60))} (${fmtDur(t.duration || 60)})` : `Sin hora en el calendario · ${fmtDur(t.duration || 60)}` }),
    meta.length ? el('div', { class: 'meta' }, meta) : null,
    t.notes ? el('div', { class: 'sheet-desc', text: t.notes }) : null,
    el('div', { class: 'sheet-actions' },
      reserve ? null : act(t.done ? '↺ Marcar pendiente' : '✓ Marcar hecha', () => { toggleDone(t); taskSheet(id); }, t.done ? '' : 'primary'),
      act(sched ? '⇄ Mover: tocar nuevo hueco' : '📅 Elegir hueco en el calendario', () => { closeModal(); enterMoveMode(id); }),
      reserve ? null : act('⚡ Próximo hueco libre', () => {
        const slot = findSlot(t.duration || 60, id);
        if (!slot) return toast('No hay huecos libres en 60 días');
        upd(slot, `→ ${fmtDay(slot.date)} ${slot.start}`); if (tab === 'week') goTo(parseYMD(slot.date));
      }),
      sched ? el('div', { class: 'sheet-row' }, act('◀ Día antes', () => shiftDay(-1)), act('Día después ▶', () => shiftDay(1))) : null,
      sched ? el('div', { class: 'sheet-row' },
        act('− 15 min', () => upd({ start: min2hm(Math.max(0, hm2min(t.start) - 15)) })), act('+ 15 min', () => upd({ start: min2hm(Math.min(1425, hm2min(t.start) + 15)) })),
        act('Más corta', () => upd({ duration: Math.max(15, (t.duration || 60) - 15) })), act('Más larga', () => upd({ duration: (t.duration || 60) + 15 }))) : null,
      prjKind && groupLeft > 1 ? el('div', { class: 'sheet-row' },
        act('🗑 Eliminar este', () => { deleteTask(id); closeModal(); toast('Bloque eliminado'); }, 'danger'),
        act(`🗑 Este y los ${groupLeft - 1} siguientes`, () => { liveTasks().filter((x) => x.groupId === t.groupId && x.date >= t.date).forEach((x) => deleteTask(x.id)); closeModal(); toast(`${groupLeft} bloques eliminados`); }, 'danger'))
      : prjKind ? act('🗑 Eliminar bloque', () => { deleteTask(id); closeModal(); toast('Bloque eliminado'); }, 'danger')
      : blkKind ? act('🗑 Eliminar bloqueo', () => { deleteTask(id); closeModal(); toast('Bloqueo eliminado'); }, 'danger')
        : sched ? act('Quitar del calendario', () => upd({ date: null, start: null }, 'Vuelve a «Por programar»')) : null),
    el('div', { class: 'muted', text: 'Consejo: en el calendario también puedes mantener pulsada la tarea y arrastrarla, o estirarla desde su borde inferior.' }),
  ];
  openModal(prjKind ? projName(t) + (t.title && t.title !== projName(t) ? ' · ' + t.title : '') : t.title || '(sin título)', body, [
    act('✎ Editar todo', () => taskModal(state.tasks[id])),
    act('Cerrar', closeModal, 'primary'),
  ], null, { sheet: true });
}

// ---------- Modo mover: tocar el hueco de destino ----------
let moveMode = null;
function enterMoveMode(id, ev) {
  const t = ev ? { title: ev.title } : state.tasks[id]; if (!t) return;
  moveMode = ev ? { event: ev } : { id };
  if (tab !== 'week') switchTab('week');
  if (ev) goTo(ev.start); else if (t.date) goTo(parseYMD(t.date));
  document.body.classList.add('move-mode');
  const bar = $('#movebar');
  bar.replaceChildren(el('span', {}, 'Toca el día y la hora para «', el('b', { text: t.title }), '» (puedes cambiar de semana con ‹ ›)'),
    el('button', { type: 'button', class: 'btn small', text: 'Cancelar', onclick: exitMoveMode }));
  bar.hidden = false;
}
function enterWorkMove(w) {
  moveMode = { work: w };
  if (tab !== 'week') switchTab('week');
  goTo(parseYMD(w.date));
  document.body.classList.add('move-mode');
  const bar = $('#movebar');
  bar.replaceChildren(el('span', {}, 'Toca el día y la hora de entrada para «', el('b', { text: w.title }), '» (puedes cambiar de semana con ‹ ›)'),
    el('button', { type: 'button', class: 'btn small', text: 'Cancelar', onclick: exitMoveMode }));
  bar.hidden = false;
}
function exitMoveMode() { moveMode = null; document.body.classList.remove('move-mode'); $('#movebar').hidden = true; }
const placeAt = (e) => {
  if (!moveMode) return;
  const col = e.target.closest?.('.day-col') || colAt(e.clientX, e.clientY);
  if (!col) return;
  e.stopPropagation(); e.preventDefault();
  if (moveMode.work) {
    const w = moveMode.work, dur = hm2min(w.end) - hm2min(w.start);
    const m = Math.max(0, Math.min(1440 - dur, Math.floor(minAt(col, e.clientY) / SNAP) * SNAP));
    exitMoveMode();
    workMove(w, col.dataset.date, min2hm(m));
    return;
  }
  if (moveMode.event) {
    const ev = moveMode.event, dur = evDur(ev);
    const m = Math.max(0, Math.min(1440 - dur, Math.floor(minAt(col, e.clientY) / SNAP) * SNAP));
    exitMoveMode();
    const st = parseYMD(col.dataset.date); st.setMinutes(m);
    moveEvent(ev, st, new Date(st.getTime() + (ev.end - ev.start)));
    return;
  }
  const t = state.tasks[moveMode.id], dur = t.duration || 60;
  const m = Math.max(0, Math.min(1440 - dur, Math.floor(minAt(col, e.clientY) / SNAP) * SNAP));
  exitMoveMode();
  upsertTask({ id: t.id, date: col.dataset.date, start: min2hm(m) });
  toast(`“${t.title}” → ${fmtDay(col.dataset.date)} ${min2hm(m)}`);
};
// En modo mover se coloca con el propio toque (pointerup), no con «click»: iOS no siempre envía click sobre zonas que no son botones
let mvDown = null, swallowAt = 0;
$('#cal-grid').addEventListener('pointerdown', (e) => {
  swallowAt = 0; // un toque nuevo: el «click fantasma» del anterior ya no va a llegar
  if (!moveMode) return; e.stopPropagation(); mvDown = { x: e.clientX, y: e.clientY, t: Date.now() };
}, true);
$('#cal-grid').addEventListener('pointerup', (e) => {
  if (!moveMode || !mvDown) return;
  const moved = Math.hypot(e.clientX - mvDown.x, e.clientY - mvDown.y);
  mvDown = null;
  if (moved > 12) return; // era un desplazamiento, no un toque
  swallowAt = Date.now(); // el «click» que sigue a este toque no debe abrir nada
  placeAt(e);
}, true);
$('#cal-grid').addEventListener('click', (e) => {
  if (moveMode || Date.now() - swallowAt < 700) { e.stopPropagation(); e.preventDefault(); swallowAt = 0; }
}, true);
document.addEventListener('keydown', (e) => { if (moveMode && e.key === 'Escape') exitMoveMode(); });

// ---------- Ajustes ----------
function settingsModal() {
  const s = state.settings;
  const w = state.work;
  const nWork = w.events.filter((e) => e.kind === 'trabajo').length;
  const fileInput = el('input', { type: 'file', multiple: true, accept: '.xlsx,.xlsm,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const initials = el('input', { value: s.initials, style: { width: '80px' } });
  const tS = el('input', { type: 'time', value: s.tripStart }), tE = el('input', { type: 'time', value: s.tripEnd });
  const dS = el('input', { type: 'time', value: s.dayWorkStart }), dE = el('input', { type: 'time', value: s.dayWorkEnd });
  const workStatus = el('div', { class: 'muted', style: { whiteSpace: 'pre-line' }, text: w.importedAt ? `${nWork} días de trabajo de ${s.initials} cargados de “${w.fileName}” (${new Date(w.importedAt).toLocaleString('es-ES')}).` : 'Aún no has cargado ninguna programación.' });
  fileInput.addEventListener('change', async () => {
    const files = [...fileInput.files]; fileInput.value = ''; // vaciar: así volver a elegir el mismo archivo también avisa
    if (!files.length) return;
    workStatus.textContent = 'Leyendo…';
    updateSettings({ initials: initials.value.trim().toUpperCase() || 'FS', tripStart: tS.value, tripEnd: tE.value, dayWorkStart: dS.value, dayWorkEnd: dE.value });
    workStatus.textContent = await importFiles(files);
  });

  // feeds
  const feeds = s.feeds.map((f) => ({ ...f }));
  const feedList = el('div', { class: 'glist', style: { maxHeight: 'none', background: 'none' } });
  const drawFeeds = () => feedList.replaceChildren(...feeds.map((f, i) => {
    const st = feedStatus(f.id);
    const name = el('input', { value: f.name, placeholder: 'Nombre (p.ej. Familia)', oninput: (e) => { f.name = e.target.value; } });
    const urlErr = el('div', { class: 'err', text: feedUrlError(f.url) });
    const url = el('input', { value: f.url, placeholder: 'webcal://p…-caldav.icloud.com/published/2/…', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', oninput: (e) => { f.url = e.target.value; urlErr.textContent = feedUrlError(f.url); } });
    const cat = el('select', { onchange: (e) => { f.category = e.target.value; } },
      el('option', { value: 'familia', text: 'Luna/Familia' }), el('option', { value: 'personal', text: 'Personal' }), el('option', { value: 'ignorar', text: 'Ignorar' }));
    cat.value = f.category;
    return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', paddingBottom: '8px', borderBottom: '1px solid var(--line-soft)' } },
      el('div', { class: 'feed' }, name, cat, el('button', { type: 'button', class: 'btn icon small', 'aria-label': 'Quitar', text: '×', onclick: () => { feeds.splice(i, 1); drawFeeds(); } })),
      url, urlErr,
      st ? el('div', { class: 'muted', text: st.ok ? `✓ Actualizado ${new Date(st.at).toLocaleTimeString('es-ES')}` : `⚠︎ ${st.error}` }) : null);
  }));
  drawFeeds();
  const proxy = el('input', { value: s.proxy, placeholder: 'https://ics-proxy.tu-usuario.workers.dev', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', inputmode: 'url' });
  const proxyErr = el('div', { class: 'err' });
  const moveBtn = el('button', { type: 'button', class: 'btn small', text: '↪ Moverlo a Calendarios', onclick: () => {
    feeds.push({ id: uid(), name: feeds.some((f) => f.category === 'familia') ? 'Calendar' : 'Familia', url: proxy.value.trim(), category: feeds.some((f) => f.category === 'familia') ? 'personal' : 'familia' });
    proxy.value = ''; drawFeeds(); showProxyErr(); feedList.scrollIntoView({ block: 'center', behavior: 'smooth' });
    toast('Movido a Calendarios. Revisa el nombre y la categoría, y pon la URL del worker en Proxy.', 5000);
  } });
  const showProxyErr = () => { proxyErr.textContent = proxyError(proxy.value); moveBtn.hidden = !isCalendarLink(proxy.value); };
  proxy.addEventListener('input', showProxyErr);
  const excelLink = el('input', { value: s.excelLink || '', placeholder: 'https://www.icloud.com/iclouddrive/…#Programacion_Anual_2026' });
  const linkStatus = el('div', { class: 'muted', style: { whiteSpace: 'pre-line' }, text: s.excelLink ? `Actualización diaria activa. Última comprobación: ${lastExcelCheck() ? new Date(lastExcelCheck()).toLocaleString('es-ES') : 'nunca'}.` : 'Sin enlace: la programación solo cambia cuando cargas el archivo a mano.' });
  const localStatus = el('div', { class: 'muted' });
  LF.getHandle().then((h) => { localStatus.textContent = h ? `📌 Archivo recordado: “${h.name}”. Se relee al abrir la app.` : ''; });
  const localBtn = LF.supported ? el('button', { type: 'button', class: 'btn small', text: '📌 Elegir y recordar archivo del ordenador', onclick: async () => {
    try {
      updateSettings({ initials: initials.value.trim().toUpperCase() || 'FS', tripStart: tS.value, tripEnd: tE.value, dayWorkStart: dS.value, dayWorkEnd: dE.value });
      const h = await LF.pick();
      const n = await readLocal(h, { force: true, ask: true });
      localStatus.textContent = `📌 Archivo recordado: “${h.name}”. Se relee al abrir la app.`;
      if (n) workStatus.textContent = excelMsg(n, h.name);
    } catch (e) { if (e.name !== 'AbortError') localStatus.textContent = '⚠︎ ' + e.message; }
  } }) : null;
  const reminder = el('input', { type: 'number', min: 1, max: 60, value: s.reminderDays || 7, style: { width: '70px' } });
  const linkBtn = el('button', { type: 'button', class: 'btn small', text: '↻ Actualizar ahora desde el enlace', onclick: async () => {
    updateSettings({ excelLink: excelLink.value.trim(), proxy: proxy.value.trim() });
    linkStatus.textContent = 'Descargando…';
    try { const n = await refreshExcel(true); linkStatus.textContent = n ? excelMsg(n, 'iCloud Drive') : 'Falta el enlace o el proxy.'; workStatus.textContent = linkStatus.textContent; }
    catch (e) { linkStatus.textContent = '⚠︎ ' + e.message; }
  } });

  // vacaciones
  const vacStatus = el('div', { class: 'muted' });
  const vacMsg = () => { const v = vacSummary(state.vac); vacStatus.textContent = state.vac.importedAt ? `✓ ${v.v} días de vacaciones, ${v.a} de asuntos propios y ${v.h} festivos/días libres — ${state.vac.fileName === 'Google Drive' ? 'leído de Drive' : 'importado'} ${new Date(state.vac.importedAt).toLocaleString('es-ES')}.` : 'Aún no has importado tu calendario de vacaciones.'; };
  vacMsg();
  const doVac = (text, name) => {
    try { const r = parseVacations(text); setVac({ ...r, fileName: name }); vacMsg(); const n = conflicts.filter((c) => c.kind === 'vacaciones').length; toast(n ? `⚠︎ ${n} día${n > 1 ? 's' : ''} de trabajo caen en días libres` : '✓ Vacaciones importadas: ningún día de trabajo cae en un día libre', 6000); }
    catch (e) { vacStatus.textContent = '⚠︎ ' + e.message; }
  };
  const vacFile = el('input', { type: 'file', accept: '.json,.ics,application/json,text/calendar' });
  vacFile.addEventListener('change', async () => { const f = vacFile.files[0]; if (f) doVac(await f.text(), f.name); vacFile.value = ''; });
  const vacPaste = el('textarea', { placeholder: 'O pega aquí lo que copia «📤 Exportar al planificador»', style: { minHeight: '60px' } });
  const vacPasteBtn = el('button', { type: 'button', class: 'btn small', text: 'Importar lo pegado', onclick: () => { if (vacPaste.value.trim()) { doVac(vacPaste.value, 'texto pegado'); vacPaste.value = ''; } } });
  const vacShow = el('input', { type: 'checkbox' }); vacShow.checked = s.vacShow !== false;
  const vacDrive = el('input', { type: 'checkbox' }); vacDrive.checked = s.vacDrive !== false;
  const vacDriveBtn = el('button', { type: 'button', class: 'btn small', text: '↻ Leer ahora de Drive', onclick: async () => {
    vacStatus.textContent = 'Buscando en Drive…';
    try {
      if (!G.isSignedIn()) await G.signIn(getClientId());
      updateSettings({ vacDrive: true }); vacDrive.checked = true;
      const prev = state.vac.sourceModified; state.vac.sourceModified = '';
      const ok = await syncVacationsFromDrive();
      if (!ok) { state.vac.sourceModified = prev; vacStatus.textContent = `No encuentro «${G.VAC_FILE}» en tu Drive. En el artefacto de vacaciones activa «Guardar en Drive».`; } else vacMsg();
    } catch (e) { vacStatus.textContent = '⚠︎ ' + e.message; }
  } });
  const nHigh = el('input', { type: 'checkbox' }); nHigh.checked = s.notifyHigh !== false;
  const nFam = el('input', { type: 'checkbox' }); nFam.checked = s.notifyFam !== false;
  const nLead = el('select', {}, ...[5, 10, 15, 30, 60].map((m) => el('option', { value: m, text: m < 60 ? `${m} minutos` : '1 hora' }))); nLead.value = String(s.notifyLead || 15);
  const cdToken = el('input', { value: s.caldavToken || '', placeholder: 'código privado (el mismo que PLANNER_TOKEN en Cloudflare)', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
  const cdStatus = el('div', { class: 'muted', text: s.caldavToken ? 'Configurado. Pulsa «Probar conexión» para comprobarlo.' : 'Sin configurar: los eventos de iCloud solo se pueden ver.' });
  const cdGen = el('button', { type: 'button', class: 'btn small', text: '🎲 Generar código', onclick: () => {
    const a = new Uint8Array(18); crypto.getRandomValues(a);
    cdToken.value = Array.from(a, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 28);
    cdStatus.textContent = 'Copia este código y ponlo en Cloudflare como secreto PLANNER_TOKEN (ver README).';
    navigator.clipboard?.writeText(cdToken.value).then(() => toast('Código copiado'), () => {});
  } });
  const cdTest = el('button', { type: 'button', class: 'btn small', text: '🔌 Probar conexión', onclick: async () => {
    const pErr = proxyError(proxy.value); if (pErr || !proxy.value.trim()) { cdStatus.textContent = '⚠︎ Primero pon bien la URL del proxy (más arriba).'; return; }
    updateSettings({ proxy: proxy.value.trim(), caldavToken: cdToken.value.trim() });
    cdStatus.textContent = 'Conectando con iCloud…';
    try { const r = await caldavCall('/caldav/calendars'); cdStatus.textContent = `✓ Conectado. Calendarios: ${r.calendars.join(', ')}`; render(); }
    catch (e) { cdStatus.textContent = '⚠︎ ' + e.message; }
  } });
  const cdOpen = el('button', { type: 'button', class: 'btn small', text: '🌐 Abrir mi worker', onclick: () => {
    const pErr = proxyError(proxy.value);
    if (pErr || !proxy.value.trim()) { cdStatus.textContent = '⚠︎ Primero pon en «Proxy para iCloud» la URL de tu worker (https://ics-proxy.….workers.dev).'; return; }
    const url = proxy.value.trim().split('?')[0].replace(/\/+$/, '') + '/caldav/calendars';
    cdStatus.textContent = 'Abierto: ' + url + ' — si ves «Código privado incorrecto…», el código nuevo del worker está bien desplegado.';
    window.open(url, '_blank');
  } });
  const clientId = el('input', { value: getClientId(), placeholder: 'xxxx.apps.googleusercontent.com', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
  const clientErr = el('div', { class: 'err' });
  const gtAuto = el('input', { type: 'checkbox' }); gtAuto.checked = s.gtasksAuto !== false;
  const checkClient = () => { const v = clientId.value.trim(); clientErr.textContent = v && !/\.apps\.googleusercontent\.com$/i.test(normalizeClientId(v)) ? 'No parece un Client ID de Google (termina en .apps.googleusercontent.com).' : ''; };
  clientId.addEventListener('input', checkClient); checkClient();
  const gState = el('div', { class: 'muted', text: G.isSignedIn() ? '✓ Conectado a Google (sincronización activa).' : 'No conectado.' });

  const hStart = el('input', { type: 'number', min: 0, max: 12, value: s.dayStart, style: { width: '70px' } });
  const hEnd = el('input', { type: 'number', min: 13, max: 24, value: s.dayEnd, style: { width: '70px' } });
  const maxH = el('input', { type: 'number', min: 0, max: 16, step: 0.5, value: s.maxTaskHours ?? 4, style: { width: '80px' } });
  const pS = el('input', { type: 'time', value: s.planStart || '08:00' }), pE = el('input', { type: 'time', value: s.planEnd || '21:00' });

  const importJson = el('input', { type: 'file', accept: 'application/json,.json', style: { display: 'none' } });
  importJson.addEventListener('change', async () => {
    const f = importJson.files[0]; if (!f) return;
    try { const data = JSON.parse(await f.text()); mergeRemote({ ...data, settingsUpdatedAt: Date.now() }); save(); toast('Copia importada'); closeModal(); } catch (e) { toast('Archivo no válido'); }
  });

  const body = [
    el('div', { class: 'section', style: { borderTop: 0, paddingTop: 0 } }, el('h3', { text: '📄 Programación anual (Excel)' }),
      el('div', { class: 'muted', text: 'Elige el Excel de la programación (descargado de Teams). Se marcan los días con tus iniciales: viaje de varios días y jornada de un día. Las celdas tachadas se ignoran. El año del nombre del archivo manda: «…2027.xlsx» solo actualiza 2027 aunque traiga otras pestañas, y se conservan los demás años.' }),
      fileInput, workStatus,
      el('div', { class: 'seg' },
        el('button', { type: 'button', class: 'btn small', text: '💼 Añadir trabajo a mano', onclick: () => workModal() }),
        el('button', { type: 'button', class: 'btn small', text: `✎ Cambios a mano (${liveWorkEdits().length})${liveWorkEdits().some((e) => e.conflict) ? ' ⚠︎' : ''}`, onclick: workEditsModal })),
      localBtn ? el('div', { class: 'muted', text: 'En el ordenador del trabajo (Edge/Chrome): si sincronizas la carpeta de Teams con OneDrive, elige aquí el archivo sincronizado y la app lo releerá sola cada vez que la abras.' }) : null,
      localBtn, localStatus,
      el('div', { class: 'row2' }, field('Recordarme actualizarla cada (días)', reminder), el('span')),
      el('details', {}, el('summary', { class: 'muted', text: 'Alternativa: enlace de iCloud Drive (actualización diaria)' }),
        field('Enlace de iCloud Drive al Excel', excelLink), el('div', { class: 'seg' }, linkBtn,
          el('button', { type: 'button', class: 'btn small', text: '🔍 Ver respuesta del proxy', onclick: () => {
            if (!proxy.value.trim() || !excelLink.value.trim()) return toast('Pega antes el proxy y el enlace');
            window.open(shareUrl(proxy.value, excelLink.value), '_blank');
          } })), linkStatus),
      el('div', { class: 'row2' }, field('Mis iniciales', initials), el('span')),
      el('div', { class: 'row2' }, field('Viaje: desde', tS), field('Viaje: hasta', tE)),
      el('div', { class: 'row2' }, field('Día suelto: desde', dS), field('Día suelto: hasta', dE))),
    el('div', { class: 'section' }, el('h3', { text: '🏖️ Vacaciones y días libres' }),
      el('div', { class: 'muted' }, 'Tu artefacto ', el('a', { href: 'https://claude.ai/artifact/DbUR5ckATSEYribZjHM5L8', target: '_blank', rel: 'noopener', text: '«Calendario de vacaciones»' }), ' guarda tus días en tu Google Drive y aquí se leen solos al sincronizar con Google. Solo se cruza con el trabajo: te avisa si te ponen a trabajar en un día libre.'),
      el('label', { class: 'chk', style: { color: 'var(--text)' } }, vacDrive, ' Leer automáticamente de mi Google Drive (lo guarda el artefacto)'), vacDriveBtn,
      el('details', {}, el('summary', { class: 'muted', text: 'O importarlo a mano (archivo o texto pegado)' }), vacFile, el('div', { class: 'seg' }, vacPaste), vacPasteBtn),
      vacStatus,
      el('label', { class: 'chk', style: { color: 'var(--text)' } }, vacShow, ' Mostrar vacaciones y festivos en el calendario')),
    el('div', { class: 'section' }, el('h3', { text: '📅 Calendarios de iCloud' }),
      el('div', { class: 'muted' }, 'En el iPhone: Calendario → Calendarios → (i) junto a “Familia” → activa “Calendario público” → Compartir enlace. Repite con “Calendar”. Pega aquí los enlaces.'),
      feedList,
      el('button', { type: 'button', class: 'btn small', text: '+ Añadir calendario', onclick: () => { feeds.push({ id: uid(), name: '', url: '', category: feeds.length ? 'personal' : 'familia' }); drawFeeds(); } }),
      field('Proxy para iCloud: la URL de tu worker de Cloudflare (https://….workers.dev)', proxy), proxyErr, moveBtn),
    el('div', { class: 'section' }, el('h3', { text: '✏️ Mover eventos de iCloud' }),
      el('div', { class: 'muted', text: 'Para mover eventos de tu calendario de Apple desde aquí, tu worker de Cloudflare necesita tu Apple ID y una contraseña específica de app (guardados como secretos allí, nunca en la app). Pasos en el README.' }),
      field('Código privado', cdToken), el('div', { class: 'seg' }, cdGen, cdTest, cdOpen), cdStatus),
    el('div', { class: 'section' }, el('h3', { text: '🔔 Avisos' }),
      el('div', { class: 'muted', text: 'Para no saturarte, solo avisa de esto (un aviso por cada cosa):' }),
      el('label', { class: 'chk', style: { color: 'var(--text)' } }, nHigh, ' Tareas de prioridad alta'),
      el('label', { class: 'chk', style: { color: 'var(--text)' } }, nFam, ' Eventos de Luna / Familia'),
      el('div', { class: 'row2' }, field('Cuánto antes', nLead), el('span')),
      el('div', { class: 'muted', text: 'Además: cambios en la programación y días de trabajo que chocan con algo.' }),
      el('div', { class: 'muted', text: 'Importante: una web no puede despertarse sola. Los avisos llegan con la app abierta o en segundo plano; si el iPhone la ha cerrado, saltan al volver a abrirla (si el evento aún no ha empezado). Para Luna/Familia, lo más fiable con el móvil bloqueado son las alertas del propio Calendario de Apple.' }),
      'Notification' in window ? el('button', { type: 'button', class: 'btn small', text: Notification.permission === 'granted' ? '✓ Notificaciones activadas' : 'Activar notificaciones del sistema', disabled: Notification.permission === 'granted', onclick: async (e) => {
        const r = await Notification.requestPermission(); e.target.textContent = r === 'granted' ? '✓ Notificaciones activadas' : 'Permiso denegado (actívalo en Ajustes del sistema)';
        if (r === 'granted') systemNotify('Planificador', 'Listo: te avisaré de tareas importantes, de Luna/Familia y de cambios en el trabajo.');
      } }) : el('div', { class: 'muted', text: 'En iPhone, las notificaciones solo funcionan con la app añadida a la pantalla de inicio.' })),
    el('div', { class: 'section' }, el('h3', { text: '🔄 Google (Tasks + sincronización)' }),
      field('Client ID de OAuth (ver README)', clientId), clientErr, gState,
      el('label', { class: 'chk', style: { color: 'var(--text)' } }, gtAuto, ' Traer automáticamente mis tareas de Google Tasks (las que tienen fecha salen ese día, arriba)'),
      (() => { const np = gPending().length, st = gtStatus(); return el('div', { class: np ? 'err' : 'muted', text: np ? `⏳ ${np} tarea${np > 1 ? 's' : ''} hecha${np > 1 ? 's' : ''} sin pasar a Google Tasks.` : `✓ Lo marcado como hecho está al día en Google Tasks${st ? ` (comprobado ${new Date(st.at).toLocaleString('es-ES')})` : ''}.` }); })(),
      el('div', { class: 'seg' }, el('button', { type: 'button', class: 'btn small', text: '✓ Ver tareas hechas y su estado en Google', onclick: gtasksStatusModal })),
      el('div', { class: 'muted', text: 'Google Tasks no comparte la hora de las tareas (solo el día): ponle la hora aquí tocándola → «Elegir hueco».' }),
      el('div', { class: 'seg' },
        el('button', { type: 'button', class: 'btn small', text: G.isSignedIn() ? 'Volver a conectar' : 'Conectar con Google', onclick: async () => { saveClient(); try { await G.signIn(getClientId()); gState.textContent = '✓ Conectado.'; await syncNow(true); vacMsg(); } catch (e) { gState.textContent = '⚠︎ ' + e.message; } } }),
        G.isSignedIn() ? el('button', { type: 'button', class: 'btn small', text: 'Desconectar', onclick: () => { G.signOut(); gState.textContent = 'Desconectado.'; setSync('off'); } }) : null)),
    el('div', { class: 'section' }, el('h3', { text: '🕘 Horario' }),
      el('div', { class: 'row2' }, field('Calendario visible desde (h)', hStart), field('hasta (h)', hEnd)),
      el('div', { class: 'row2' }, field('Autoprogramar tareas desde', pS), field('hasta', pE)),
      el('div', { class: 'row2' }, field('Máximo de horas de tareas al día (para las sugerencias)', maxH), el('span'))),
    el('div', { class: 'section' }, el('h3', { text: '💾 Copia de seguridad' }),
      el('div', { class: 'seg' },
        el('button', { type: 'button', class: 'btn small', text: 'Exportar JSON', onclick: () => { const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(exportable(), null, 1)], { type: 'application/json' })), download: `planificador-${toYMD(new Date())}.json` }); a.click(); } }),
        el('button', { type: 'button', class: 'btn small', text: 'Importar JSON', onclick: () => importJson.click() }), importJson)),
  ];
  const saveClient = () => { const v = normalizeClientId(clientId.value); clientId.value = v; try { localStorage.setItem(CLIENT_KEY, v); } catch {} G.setClientId(v); };
  showProxyErr();
  openModal('Ajustes', [...body, el('div', { class: 'muted', style: { textAlign: 'center', marginTop: '8px' }, text: `Versión de la app: ${APP_VERSION}` })], [
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Guardar' }),
  ], async () => {
    const pErr = proxyError(proxy.value), fErr = feeds.map((f) => feedUrlError(f.url)).find(Boolean);
    if (pErr || fErr) { showProxyErr(); (pErr ? proxy : feedList).scrollIntoView({ block: 'center', behavior: 'smooth' }); toast('⚠︎ Revisa los campos marcados en rojo', 4000); return; }
    saveClient();
    updateSettings({
      initials: initials.value.trim().toUpperCase() || 'FS', tripStart: tS.value, tripEnd: tE.value, dayWorkStart: dS.value, dayWorkEnd: dE.value,
      feeds: feeds.filter((f) => f.url.trim()).map((f) => ({ ...f, url: f.url.trim(), name: f.name.trim() || 'Calendario' })),
      proxy: proxy.value.trim(), excelLink: excelLink.value.trim(), vacShow: vacShow.checked, vacDrive: vacDrive.checked,
      notifyHigh: nHigh.checked, notifyFam: nFam.checked, notifyLead: +nLead.value || 15, caldavToken: cdToken.value.trim(), gtasksAuto: gtAuto.checked, reminderDays: Math.max(1, +reminder.value || 7),
      dayStart: Math.max(0, Math.min(12, +hStart.value || 6)), dayEnd: Math.max(13, Math.min(24, +hEnd.value || 23)),
      planStart: pS.value || '08:00', planEnd: pE.value || '21:00', maxTaskHours: Math.max(0, Math.min(16, parseFloat(String(maxH.value).replace(',', '.')) || 0)),
    });
    closeModal();
    clearFeedCache();
    const nFeeds = state.settings.feeds.filter((f) => f.category !== 'ignorar').length;
    toast(nFeeds ? `✓ Guardado. Descargando ${nFeeds} calendario${nFeeds > 1 ? 's' : ''}…` : '✓ Guardado', 3000);
    await refreshFeeds(true);
    render();
    const bad = feedProblems();
    if (bad.length) toast(`⚠︎ ${bad[0].f.name}: ${bad[0].st.error}`, 7000);
    else if (nFeeds) toast(`✓ ${nFeeds} calendario${nFeeds > 1 ? 's' : ''} de iCloud cargado${nFeeds > 1 ? 's' : ''}`, 3000);
  });
}

const EXCEL_KEY = 'cfs.excelCheck';
const lastExcelCheck = () => { try { return +localStorage.getItem(EXCEL_KEY) || 0; } catch { return 0; } };
const excelMsg = (n, name) => {
  const cmp = n.changes ? `📄 ${n.changes} cambio${n.changes > 1 ? 's' : ''} respecto a la anterior (${diffSummary(n.diff)}) — pulsa «Ver cambios» en el aviso de arriba.`
    : n.changes === 0 ? '✅ Sin cambios respecto a la anterior (de hoy en adelante).' : '';
  const first = n.firstYears?.length ? `🆕 Primera vez que se carga ${n.firstYears.join(' y ')}: no hay versión anterior con la que comparar.` : '';
  const ed = n.edits?.done || n.edits?.clash ? `\n✎ ${n.edits.done ? `El Excel ya recoge ${n.edits.done} de tus cambios a mano (quitados).` : ''}${n.edits.done && n.edits.clash ? ' ' : ''}${n.edits.clash ? `⚠︎ ${n.edits.clash} cambio${n.edits.clash > 1 ? 's' : ''} a mano no coincide${n.edits.clash > 1 ? 'n' : ''} con el Excel nuevo: revísalo${n.edits.clash > 1 ? 's' : ''} en «Cambios a mano».` : ''}` : '';
  return [cmp, first].filter(Boolean).join(' ') + ed + `\n✓ ${n.ignored?.length ? `Solo ${n.years.join(', ')} (por el nombre del archivo; pestañas ${n.ignored.join(', ')} ignoradas): ` : ''}${n.work} días de trabajo, ${n.fest} festivos (${n.years.join(', ')})${n.cancelled ? ` · ${n.cancelled} cancelados (tachados) ignorados` : ''} — “${name}”, ${new Date().toLocaleString('es-ES')}.`;
};
/** Importa uno o varios Excel seguidos (p.ej. 2026 y 2027 a la vez) y devuelve el resumen de cada uno. */
async function importFiles(files) {
  const out = [];
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    try { out.push(excelMsg(await importExcel(await f.arrayBuffer(), f.name, { fileModified: f.lastModified }), f.name)); }
    catch (e) { out.push(`⚠︎ “${f.name}”: ${e.message}`); }
  }
  return out.join('\n\n');
}

/** Descarga el Excel desde el enlace de iCloud Drive (vía proxy). Una vez al día salvo force. */
const shareUrl = (proxy, link) => `${proxy.trim().replace(/[?&]$/, '')}${proxy.includes('?') ? '&' : '?'}share=${encodeURIComponent(link.trim())}`;
async function refreshExcel(force = false) {
  const { excelLink, proxy } = state.settings;
  if (!excelLink || !proxy) return null;
  if (!force && Date.now() - lastExcelCheck() < 20 * 3600 * 1000) return null;
  const url = shareUrl(proxy, excelLink);
  if (!/^https:\/\//i.test(proxy)) throw new Error('La URL del proxy debe empezar por https://');
  let r;
  try { r = await fetch(url, { cache: 'no-store' }); }
  catch (e) { throw new Error(`No hay respuesta válida del proxy (${e.message}). Pulsa «🔍 Ver respuesta del proxy» para ver el error real.`); }
  if (!r.ok) throw new Error(`No se pudo descargar el Excel: ${(await r.text()).slice(0, 160)}`);
  const name = decodeURIComponent((excelLink.split('#')[1] || 'Programación Anual')).replace(/_/g, ' ');
  const n = await importExcel(await r.arrayBuffer(), name);
  try { localStorage.setItem(EXCEL_KEY, String(Date.now())); } catch {}
  return n;
}
const LOCAL_KEY = 'cfs.localCheck';
const lastLocalCheck = () => { try { return +localStorage.getItem(LOCAL_KEY) || 0; } catch { return 0; } };

/** Lee el archivo local recordado. Importa si cambió (o si force). */
async function readLocal(h, { force = false, ask = false } = {}) {
  if (await LF.permission(h, ask) !== 'granted') return null;
  const f = await h.getFile();
  try { localStorage.setItem(LOCAL_KEY, String(Date.now())); } catch {}
  if (!force && state.work.fileModified === f.lastModified && state.work.fileName === f.name) return null;
  const n = await importExcel(await f.arrayBuffer(), f.name, { fileModified: f.lastModified });
  return n;
}

async function autoRefreshExcel() {
  try {
    const h = await LF.getHandle();
    if (h) { const n = await readLocal(h); if (n) toast('📄 Programación actualizada desde el archivo del ordenador'); }
    else { const n = await refreshExcel(false); if (n) toast('Programación actualizada desde iCloud Drive'); }
  } catch (e) { toast('⚠︎ Programación: ' + e.message, 5000); }
  updateExcelBtn();
}

/** Botón de arriba: recordatorio si la programación está vieja, o releer el archivo local si falta permiso. */
async function updateExcelBtn() {
  const btn = $('#excel-btn');
  const days = Math.floor((Date.now() - Math.max(state.work.importedAt || 0, lastLocalCheck())) / 86400000);
  const stale = state.work.importedAt && days >= (state.settings.reminderDays || 7);
  const h = await LF.getHandle();
  const needPerm = h && (await LF.permission(h).catch(() => 'denied')) !== 'granted';
  btn.hidden = !(stale || needPerm);
  const narrow = window.innerWidth <= 720;
  btn.textContent = needPerm ? (narrow ? '📄 Releer' : '📄 Releer programación') : (narrow ? `📄 ${days} d` : `📄 Actualizar programación (hace ${days} días)`);
  btn.title = needPerm ? 'Volver a leer el Excel recordado del ordenador' : `La programación se cargó hace ${days} días. Pulsa para elegir el archivo actualizado.`;
}
const pickerInput = el('input', { type: 'file', multiple: true, accept: '.xlsx,.xlsm,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', style: { display: 'none' } });
document.body.append(pickerInput);
pickerInput.addEventListener('change', async () => {
  const files = [...pickerInput.files]; pickerInput.value = '';
  if (!files.length) return;
  excelResult(await importFiles(files)); updateExcelBtn();
});
function excelResult(text) {
  const changed = state.work.lastDiff && /📄 \d+ cambio/.test(text);
  openModal('📄 Programación cargada', [el('div', { class: 'muted', style: { whiteSpace: 'pre-line' }, text: text.replace(/ — pulsa «Ver cambios» en el aviso de arriba\./g, '.') })],
    [liveWorkEdits().some((e) => e.conflict) ? el('button', { type: 'button', class: 'btn', text: '✎ Cambios a mano', onclick: workEditsModal }) : null,
     changed ? el('button', { type: 'button', class: 'btn', text: 'Ver cambios', onclick: workDiffModal }) : null,
     el('button', { type: 'button', class: 'btn primary', text: 'Entendido', onclick: () => { closeModal(); render(); } })].filter(Boolean));
}
async function excelBtnClick() {
  const h = await LF.getHandle();
  if (h) {
    try { const n = await readLocal(h, { force: true, ask: true }); if (n) { excelResult(excelMsg(n, h.name)); updateExcelBtn(); return; } }
    catch (e) { toast('⚠︎ No pude leer “' + h.name + '”: ' + e.message + '. Elige el archivo de nuevo.', 6000); }
  }
  pickerInput.click();
}

// La librería de Excel (~900 KB) solo se descarga cuando hace falta, no al abrir la app
let xlsxP = null;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve();
  xlsxP ||= new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
    sc.onload = () => res(); sc.onerror = () => { xlsxP = null; rej(new Error('No se pudo descargar el lector de Excel (¿sin conexión?)')); };
    document.head.appendChild(sc);
  });
  return xlsxP;
}
async function importExcel(buf, fileName, meta = {}) {
  await loadXLSX();
  const wb = XLSX.read(buf, { type: 'array', cellStyles: true });
  const s = state.settings;
  const r = parseProgramacion(wb, { initials: s.initials, tripHours: [s.tripStart, s.tripEnd], dayHours: [s.dayWorkStart, s.dayWorkEnd] });
  if (!r.years.length) throw new Error('No encuentro ninguna hoja “Programación AAAA” en el archivo');
  // El año del nombre del archivo manda: «…2027.xlsx» solo actualiza 2027 (sus otras pestañas pueden estar desfasadas)
  const nameYears = [...new Set((String(fileName).match(/20\d{2}/g) || []).map(Number))];
  let years = r.years, ignored = [];
  if (nameYears.length) {
    years = r.years.filter((y) => nameYears.includes(y));
    if (!years.length) throw new Error(`El archivo se llama ${nameYears.join('/')} pero no tiene la pestaña «Programación ${nameYears[0]}»`);
    ignored = r.years.filter((y) => !years.includes(y));
    r.events = r.events.filter((e) => years.includes(+e.date.slice(0, 4)));
    r.cancelled = r.cancelled.filter((c) => years.includes(+c.date.slice(0, 4)));
    r.years = years;
  }
  const keep = state.work.events.filter((e) => !r.years.includes(+e.date.slice(0, 4)));
  // ¿qué ha cambiado respecto a la programación anterior? (solo de hoy en adelante)
  // solo se comparan los años que ya estaban cargados (la primera carga de un año no es un «cambio»)
  const prevYears = r.years.filter((y) => state.work.events.some((e) => e.kind === 'trabajo' && +e.date.slice(0, 4) === y));
  const diff = prevYears.length ? diffWork(state.work.events, r.events, prevYears, toYMD(new Date())) : null;
  const lastDiff = diff && diff.total ? { ...diff, at: Date.now(), fileName } : state.work.lastDiff || null;
  const edits = reconcileWorkEdits(r.events, r.years, diff);
  setWork({ events: [...keep, ...r.events], fileName, importedAt: Date.now(), fileModified: meta.fileModified || null, lastDiff });
  return { work: r.events.filter((e) => e.kind === 'trabajo').length, fest: r.events.filter((e) => e.kind === 'festivo').length, years: r.years, cancelled: r.cancelled.length, changes: diff ? diff.total : null, diff, firstYears: r.years.filter((y) => !prevYears.includes(y)), ignored, edits };
}

// ---------- Aviso de cambios en la programación ----------
const DIFF_SEEN = 'cfs.diffSeen', DIFF_NOTIFIED = 'cfs.diffNotified';
function checkWorkDiff() {
  const d = state.work.lastDiff;
  if (!d || !d.total) return null;
  // aviso del sistema una sola vez por cambio (también si llegó desde otro dispositivo)
  if (+lsGet(DIFF_NOTIFIED) < d.at) { lsSet(DIFF_NOTIFIED, d.at); systemNotify('📄 La programación ha cambiado', `${diffSummary(d)}. Toca para ver los días.`, 'programacion'); }
  return +lsGet(DIFF_SEEN) < d.at ? d : null;
}
function workDiffModal() {
  const d = state.work.lastDiff;
  if (!d) return;
  lsSet(DIFF_SEEN, d.at);
  const row = (x, cls, extra) => el('button', { type: 'button', class: `diff-row ${cls}`, onclick: () => { closeModal(); switchTab('week'); goTo(parseYMD(x.date)); } },
    el('b', { class: 'dd', text: fmtDay(x.date) }), el('div', {}, extra ? el('div', { class: 'muted', text: extra }) : null, el('div', { text: x.text })));
  openModal('📄 Cambios en la programación', [
    el('div', { class: 'muted', text: `Comparada con la anterior (${new Date(d.at).toLocaleString('es-ES')}), de hoy en adelante: ${diffSummary(d)}.` }),
    d.added.length ? el('div', { class: 'section' }, el('h3', { text: `➕ Días nuevos (${d.added.length})` }), d.added.map((x) => row(x, 'add'))) : null,
    d.removed.length ? el('div', { class: 'section' }, el('h3', { text: `➖ Días quitados (${d.removed.length})` }), d.removed.map((x) => row(x, 'del'))) : null,
    d.changed.length ? el('div', { class: 'section' }, el('h3', { text: `✏️ Días cambiados (${d.changed.length})` }), d.changed.map((x) => row(x, 'chg', 'Antes: ' + x.before))) : null,
    el('div', { class: 'muted', text: 'Si alguno cae en un día libre o choca con algo, lo verás también en ⚠︎ Solapes.' }),
  ], [el('button', { type: 'button', class: 'btn primary', text: 'Entendido', onclick: () => { closeModal(); render(); } })]);
}

// ---------- Google Tasks ----------
async function googleTasksModal() {
  if (!getClientId()) { toast('Primero configura el Client ID de Google en Ajustes'); settingsModal(); return; }
  try { if (!G.isSignedIn()) await G.signIn(getClientId()); } catch (e) { toast('Google: ' + e.message, 5000); return; }
  openModal('Importar de Google Tasks', [el('div', { class: 'muted', text: 'Cargando listas…' })], []);
  let lists;
  try {
    lists = await G.listTaskLists();
    await Promise.all(lists.map(async (l) => { l.items = await G.listTasks(l.id); }));
  } catch (e) { openModal('Importar de Google Tasks', [el('div', { text: '⚠︎ ' + e.message })], [el('button', { type: 'button', class: 'btn', text: 'Cerrar', onclick: closeModal })]); return; }
  const imported = new Set(liveTasks().filter((t) => t.google).map((t) => t.google.taskId));
  const checks = [];
  let prio = '';
  const groups = lists.map((l) => {
    const items = l.items.filter((it) => it.title?.trim());
    const boxes = items.map((it) => {
      const already = imported.has(it.id);
      const cb = el('input', { type: 'checkbox', disabled: already });
      if (!already) checks.push({ cb, it, list: l });
      return el('label', {}, cb, el('div', {}, el('div', { text: it.title }),
        el('div', { class: 'muted', text: [already ? 'Ya importada' : '', it.due ? 'Vence ' + fmtDay(it.due.slice(0, 10)) : '', (it.notes || '').slice(0, 80)].filter(Boolean).join(' · ') })));
    });
    const all = el('button', { type: 'button', class: 'btn small', text: 'Todas', onclick: () => { const mine = checks.filter((c) => c.list === l); const on = !mine.every((c) => c.cb.checked); mine.forEach((c) => { c.cb.checked = on; }); } });
    return el('div', { class: 'section' }, el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, el('h3', { text: `${l.title} (${items.length})` }), items.length ? all : null),
      el('div', { class: 'glist' }, boxes.length ? boxes : el('div', { class: 'muted', text: 'Sin tareas pendientes' })));
  });
  openModal('Importar de Google Tasks', [
    field('Prioridad para las importadas', seg(PRIORITIES, prio, (v) => { prio = v; })),
    ...groups,
  ], [
    el('button', { type: 'button', class: 'btn', text: 'Cancelar', onclick: closeModal }),
    el('button', { type: 'submit', class: 'btn primary', text: 'Importar seleccionadas' }),
  ], () => {
    const sel = checks.filter((c) => c.cb.checked);
    sel.forEach(({ it, list }, i) => upsertTask({ title: it.title.trim(), notes: it.notes || '', due: it.due ? it.due.slice(0, 10) : '', priority: prio, google: { listId: list.id, taskId: it.id }, order: Date.now() + i }));
    closeModal();
    toast(`${sel.length} tareas importadas`);
    if (sel.length) switchTab('backlog');
  });
}

// ======================================================================
// Sincronización (Google Drive appData)
// ======================================================================
let syncTimer = null, syncing = false;
function setSync(st, msg) {
  const dot = $('#sync-dot');
  dot.className = 'dot ' + ({ ok: 'ok', pending: 'pending', err: 'err', syncing: 'pending' }[st] || '');
  $('#sync-label').textContent = { ok: 'Sincronizado', pending: 'Sin sincronizar', err: 'Error', syncing: 'Sincronizando…' }[st] || 'Google';
  $('#sync-btn').classList.toggle('attn', st === 'pending' || st === 'err');
  $('#sync-btn').title = msg || 'Sincronizar con Google (Tasks y copia en Drive)';
}
const GT_STATUS = 'cfs.gtStatus';
const gtStatus = () => { try { return JSON.parse(lsGet(GT_STATUS)) || null; } catch { return null; } };
/** Estado, tarea a tarea, de lo marcado como hecho frente a Google Tasks. */
function gtasksStatusModal() {
  const st = gtStatus(), missing = new Set(st?.missing || []);
  const tasks = liveTasks().filter((t) => t.google && (t.done || missing.has(t.google.taskId) || (t.google.gDone !== undefined && !!t.done !== !!t.google.gDone)))
    .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const stateOf = (t) => missing.has(t.google.taskId) ? ['gone', '✕ Ya no está en Google Tasks (borrada o movida de lista)']
    : (t.google.gDone === undefined ? !t.done : !!t.done === !!t.google.gDone) ? ['ok', t.done ? '✓ Hecha también en Google' : '✓ Pendiente también en Google']
    : ['wait', t.done ? '⏳ Falta marcarla en Google' : '⏳ Falta desmarcarla en Google'];
  const rows = tasks.map((t) => { const [k, txt] = stateOf(t); return el('div', { class: `gt-row ${k}` }, el('div', { class: 't', text: t.title }), el('div', { class: 'muted', text: txt + (t.doneAt ? ` · hecha ${new Date(t.doneAt).toLocaleDateString('es-ES')}` : '') })); });
  const nWait = tasks.filter((t) => stateOf(t)[0] === 'wait').length;
  openModal('Google Tasks: tareas hechas', [
    el('div', { class: 'muted', text: st ? `Última comprobación con Google: ${new Date(st.at).toLocaleString('es-ES')}.` : 'Aún no se ha comprobado con Google en este dispositivo.' }),
    el('div', { class: nWait ? 'err' : 'muted', text: nWait ? `${nWait} sin pasar a Google: pulsa «Sincronizar ahora».` : 'Todo al día con Google Tasks.' }),
    ...(rows.length ? rows : [el('div', { class: 'empty', text: 'No hay tareas de Google Tasks marcadas como hechas.' })]),
  ], [el('button', { type: 'button', class: 'btn', text: 'Cerrar', onclick: closeModal }),
    el('button', { type: 'button', class: 'btn primary', text: '↻ Sincronizar ahora', onclick: async () => { closeModal(); await syncNow(true); gtasksStatusModal(); } })]);
}
/** Trae automáticamente las tareas de Google Tasks (nuevas, cambios, completadas y borradas). Devuelve cuántas son nuevas. */
async function syncGoogleTasks() {
  if (!G.isSignedIn()) return { added: 0, pushed: 0 };
  const auto = state.settings.gtasksAuto !== false; // sin importación automática, igualmente se envían las tareas hechas
  const lists = await G.listTaskLists();
  const byGid = new Map(Object.values(state.tasks).filter((t) => t.google?.taskId).map((t) => [t.google.taskId, t]));
  let added = 0, changed = 0, pushed = 0, failed = 0, i = 0;
  const now = Date.now(), seen = new Set();
  for (const l of lists) {
    for (const g of await G.listTasks(l.id, { all: true })) {
      seen.add(g.id);
      const loc = byGid.get(g.id);
      const due = g.due ? g.due.slice(0, 10) : '';
      const done = g.status === 'completed';
      if (!loc) {
        if (!auto || g.deleted || done || !g.title?.trim()) continue;
        const id = uid();
        state.tasks[id] = { id, title: g.title.trim(), notes: g.notes || '', due, date: null, start: null, duration: 60, done: false, priority: '', category: '', order: now + i++, createdAt: now, updatedAt: now, google: { listId: l.id, taskId: g.id, updated: g.updated || '' } };
        added++; continue;
      }
      if (loc.deleted) continue; // borrada aquí: no la resucitamos
      if (g.deleted) { if (auto) { state.tasks[loc.id] = { id: loc.id, deleted: true, updatedAt: now }; changed++; } continue; }
      // 1) lo marcado aquí (o en otro dispositivo) que aún no está en Google → se envía
      const known = loc.google.gDone;
      const want = !!loc.done;
      const pending = known === undefined ? want && !done : want !== !!known;
      if (pending && want !== done) {
        try {
          const r = await G.setTaskCompleted(l.id, g.id, want);
          state.tasks[loc.id] = { ...loc, google: { ...loc.google, listId: l.id, gDone: want, updated: r?.updated || g.updated || '' } };
          pushed++; changed++;
        } catch (e) { failed++; }
        continue;
      }
      if (pending || known === undefined) { // ya coincide con Google: anotarlo
        state.tasks[loc.id] = { ...state.tasks[loc.id], google: { ...loc.google, gDone: done } }; changed++;
      }
      // 2) cambios hechos en Google → se traen
      if (!auto || (g.updated || '') <= (loc.google.updated || '')) continue;
      state.tasks[loc.id] = { ...loc, title: g.title?.trim() || loc.title, notes: g.notes ?? loc.notes, due, done, doneAt: done ? (loc.doneAt || now) : null, google: { ...loc.google, listId: l.id, updated: g.updated || '', gDone: done }, updatedAt: now };
      changed++;
    }
  }
  if (added || changed) { save({ sync: false }); G.driveSave(exportable()).catch(() => {}); }
  if (failed) toast(`⚠︎ ${failed} tarea(s) no se pudieron marcar en Google Tasks; se reintentará en la próxima sincronización`, 5000);
  // tareas de Google que ya no aparecen allí (borradas o movidas de lista): no se pueden marcar
  const missing = liveTasks().filter((t) => t.google && !seen.has(t.google.taskId)).map((t) => t.google.taskId);
  lsSet(GT_STATUS, JSON.stringify({ at: Date.now(), pushed, failed, missing }));
  return { added, pushed, failed, missing: missing.length };
}

/** Lee de Drive el archivo que guarda el artefacto de vacaciones y lo importa si es nuevo. */
async function syncVacationsFromDrive() {
  if (state.settings.vacDrive === false || !G.isSignedIn()) return false;
  const r = await G.latestVacationFile(state.vac.sourceModified);
  if (!r || r.unchanged) return false;
  const v = parseVacations(r.text);
  const before = conflicts.filter((c) => c.kind === 'vacaciones').length;
  setVac({ ...v, fileName: 'Google Drive', sourceModified: r.modifiedTime });
  const n = conflicts.filter((c) => c.kind === 'vacaciones').length;
  toast(`🏖️ Vacaciones actualizadas desde Drive${n ? ` · ⚠︎ ${n} día${n > 1 ? 's' : ''} de trabajo en días libres` : ''}`, 5000);
  return true;
}

async function syncNow(interactive = false) {
  if (syncing) return;
  if (!getClientId()) { if (interactive) settingsModal(); return; }
  try {
    if (!G.isSignedIn()) {
      if (!interactive) { const np = gPending().length; setSync('pending', np ? `${np} tarea${np > 1 ? 's' : ''} hecha${np > 1 ? 's' : ''} sin pasar a Google Tasks: pulsa para sincronizar` : 'Pulsa para conectar con Google y sincronizar'); return; }
      await G.signIn(getClientId());
    }
    syncing = true; setSync('syncing');
    const remote = await G.driveLoad();
    if (mergeRemote(remote)) render();
    await G.driveSave(exportable());
    let gtErr = null;
    const { added: n, pushed, failed } = await syncGoogleTasks().catch((e) => { gtErr = e; toast('Google Tasks: ' + e.message, 6000); return { added: 0, pushed: 0, failed: 0 }; });
    if (pushed) toast(`✓ ${pushed} tarea${pushed > 1 ? 's' : ''} marcada${pushed > 1 ? 's' : ''} en Google Tasks`, 6000);
    else if (interactive && !gtErr && !failed) toast('✓ Sincronizado · Google Tasks al día (nada pendiente de marcar)', 4000);
    await syncVacationsFromDrive().catch((e) => toast('Vacaciones (Drive): ' + e.message, 5000));
    if (n) toast(`📥 ${n} tarea${n > 1 ? 's' : ''} nueva${n > 1 ? 's' : ''} de Google Tasks`, 4000);
    setSync('ok', 'Sincronizado ' + new Date().toLocaleTimeString('es-ES'));
  } catch (e) { setSync('err', e.message); if (interactive) toast('Sincronización: ' + e.message, 5000); }
  finally { syncing = false; }
}
onChange(({ sync }) => {
  render();
  if (sync && getClientId()) { setSync('pending'); clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(false), 1500); }
});

// ======================================================================
// Navegación / arranque
// ======================================================================
function goTo(d) { anchor = d; renderWeek(); }
function step(dir) { anchor = addDays(viewDays === 7 ? mondayOf(anchor) : anchor, dir * viewDays); renderWeek(); }
function switchTab(t) {
  tab = t;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + t));
  document.body.classList.toggle('tab-backlog', t === 'backlog');
  document.body.classList.toggle('tab-today', t === 'today' || t === 'projects');
  lsSet('cfs.tab', t);
  render();
}
function computeViewDays() {
  // una sola vez en el móvil: quien tenía la semana pasa a «3 días» (si vuelve a elegir Semana, se respeta)
  if (window.innerWidth <= 720 && !lsGet('cfs.view3')) { lsSet('cfs.view3', '1'); if (+lsGet(VIEW_KEY) === 7) lsSet(VIEW_KEY, 3); }
  const saved = +lsGet(VIEW_KEY);
  // sin preferencia guardada: en el móvil «3 días» (7 columnas no caben), en el ordenador la semana
  const nv = [1, 3, 7].includes(saved) ? saved : (window.innerWidth <= 720 ? 3 : 7);
  if (nv !== viewDays) { viewDays = nv; return true; }
  return false;
}
function setView(n) {
  if (viewDays === 7 && n !== 7) { const t = new Date(); const w = visibleDays(); anchor = w.some((d) => toYMD(d) === toYMD(t)) ? t : w[0]; }
  viewDays = n; lsSet(VIEW_KEY, n); renderWeek();
}
function scrollToMorning() {
  const now = new Date();
  const m = Math.max(dayStartMin(), Math.min(now.getHours() * 60 - 90, 7 * 60));
  $('#cal-scroll').scrollTop = (m - dayStartMin()) * ppm();
}

document.querySelectorAll('#view-seg button').forEach((b) => { b.onclick = () => setView(+b.dataset.days); });
$('#zoom-in').onclick = () => applyZoom(hourPx() * 1.25);
$('#zoom-out').onclick = () => applyZoom(hourPx() / 1.25);
$('#tray-head').onclick = () => { const t = $('#tray'); t.classList.toggle('closed'); lsSet('cfs.tray', t.classList.contains('closed') ? '0' : '1'); };
if (lsGet('cfs.tray') === '0') $('#tray').classList.add('closed');
$('#add-btn').onclick = () => taskModal(null);
// iOS: impedir el zoom de toda la página con dos dedos (solo se hace zoom de horas dentro del calendario)
for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
// deslizar a izquierda/derecha sobre el calendario para cambiar de semana (o de días)
{
  const sc = $('#cal-scroll'); let sw = null;
  sc.addEventListener('touchstart', (e) => { sw = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null; }, { passive: true });
  sc.addEventListener('touchend', (e) => {
    if (!sw || drag || pressSt || Date.now() - dragEndedAt < 800) { sw = null; return; }
    const t = e.changedTouches[0], dx = t.clientX - sw.x, dy = t.clientY - sw.y, dt = Date.now() - sw.t; sw = null;
    if (!drag && Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 2 && dt < 700) step(dx < 0 ? 1 : -1);
  }, { passive: true });
}
// pellizcar para hacer zoom de horas (2 dedos sobre el calendario)
{
  const sc = $('#cal-scroll');
  let pinch = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const grid = $('#cal-grid');
  sc.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2) return;
    cancelPress();
    const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2 - sc.getBoundingClientRect().top;
    pinch = { d0: dist(e.touches), h0: hourPx(), h: hourPx(), midY, at: sc.scrollTop + midY };
    grid.style.transformOrigin = `0 ${pinch.at}px`;
  }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    pinch.h = Math.max(ZMIN, Math.min(ZMAX, pinch.h0 * dist(e.touches) / pinch.d0));
    grid.style.transform = `scaleY(${pinch.h / pinch.h0})`; // vista previa fluida
  }, { passive: false });
  const end = () => {
    if (!pinch) return;
    const { h0, h, at, midY } = pinch; pinch = null;
    grid.style.transform = ''; grid.style.transformOrigin = '';
    const min = at / (h0 / 60) + dayStartMin();
    const v = Math.round(h);
    document.documentElement.style.setProperty('--hour', v + 'px');
    lsSet(ZOOM_KEY, v);
    renderWeek();
    sc.scrollTop = (min - dayStartMin()) * ppm() - midY;
  };
  sc.addEventListener('touchend', (e) => { if (e.touches.length < 2) end(); });
  sc.addEventListener('touchcancel', end);
  // Safari: evitar que el pellizco haga zoom de toda la página
  for (const ev of ['gesturestart', 'gesturechange']) sc.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
}
$('#search-btn').onclick = searchModal;
document.querySelectorAll('.sug-btn').forEach((b) => { b.onclick = suggestModal; });
$('#proj-add').onclick = () => projectModal(null);
document.querySelectorAll('#period-seg button').forEach((b) => { b.onclick = () => { period = b.dataset.p; periodAnchor = null; renderProjects(); }; });
const shiftPeriod = (n) => { const a = periodAnchor ? new Date(periodAnchor) : new Date(); if (period === 'week') a.setDate(a.getDate() + 7 * n); else if (period === 'month') a.setMonth(a.getMonth() + n, 1); else a.setFullYear(a.getFullYear() + n); periodAnchor = a; renderProjects(); };
$('#period-prev').onclick = () => shiftPeriod(-1);
$('#period-next').onclick = () => shiftPeriod(1);
$('#today-prev').onclick = () => { todayAnchor = addDays(todayAnchor || new Date(), -1); renderToday(); };
$('#today-next').onclick = () => { todayAnchor = addDays(todayAnchor || new Date(), 1); renderToday(); };
$('#today-now').onclick = () => { todayAnchor = null; renderToday(); };
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
$('#today').onclick = () => { goTo(new Date()); scrollToMorning(); };
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
$('#settings-btn').onclick = settingsModal;
$('#conflict-btn').onclick = conflictsModal;
$('#excel-btn').onclick = excelBtnClick;
$('#sync-btn').onclick = () => syncNow(true);
$('#side-add').onclick = () => taskModal(null);
$('#gtasks-btn').onclick = googleTasksModal;
$('#filter-cat').onchange = renderKanban;
$('#filter-scheduled').onchange = renderKanban;
$('#filter-done').onchange = renderKanban;
$('#quick-add').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#quick-title').value.trim(); if (!v) return;
  const cat = $('#filter-cat').value;
  upsertTask({ title: v, priority: $('#quick-prio').value, category: cat && cat !== '-' ? cat : '' });
  $('#quick-title').value = '';
  toast('Tarea añadida');
});
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || modal.open || moveMode) return;
  const ae = document.activeElement;
  if (ae && (/INPUT|TEXTAREA|SELECT/.test(ae.tagName) || ae.isContentEditable)) return;
  // Cmd/Ctrl+F → buscador; cualquier otra combinación con Cmd/Ctrl/Alt es del navegador (nueva ventana, atrás…)
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); searchModal(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // ← → y T actúan sobre la pestaña que se ve
  const nav = {
    today: { prev: () => $('#today-prev').click(), next: () => $('#today-next').click(), now: () => $('#today-now').click() },
    projects: { prev: () => shiftPeriod(-1), next: () => shiftPeriod(1), now: () => { periodAnchor = null; renderProjects(); } },
    week: { prev: () => step(-1), next: () => step(1), now: () => $('#today').click() },
  }[tab];
  if (k === 'ArrowLeft' && nav) { e.preventDefault(); nav.prev(); }
  else if (k === 'ArrowRight' && nav) { e.preventDefault(); nav.next(); }
  else if (k === 't' && nav) nav.now();
  else if (k === 'n') { e.preventDefault(); taskModal(null); }
  else if (k === '/') { e.preventDefault(); searchModal(); }
});
let rT;
window.addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(() => { render(); }, 120); });
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  render();
  await refreshFeeds(); render();
  if (G.isSignedIn()) syncNow(false);
  autoRefreshExcel();
});
setInterval(() => { if (!drag) renderWeek(); }, 60000);
setInterval(async () => { if (document.visibilityState === 'visible') { await refreshFeeds(); render(); } }, 15 * 60000);

computeViewDays();
if (+lsGet(ZOOM_KEY)) document.documentElement.style.setProperty('--hour', Math.max(ZMIN, Math.min(ZMAX, +lsGet(ZOOM_KEY))) + 'px');
renderFilters();
render();
scrollToMorning();
if (['today', 'backlog', 'projects'].includes(lsGet('cfs.tab'))) switchTab(lsGet('cfs.tab'));
window.__appReady = true;
$('#boot').hidden = true;
if (getClientId()) syncNow(false); // conectado → sincroniza; si no, el botón avisa (y dice si hay tareas hechas sin pasar a Google)
refreshFeeds().then(() => render());
setTimeout(autoRefreshExcel, 2500);
setInterval(() => { if (document.visibilityState === 'visible') autoRefreshExcel(); }, 3600 * 1000);
updateExcelBtn();
if (!state.work.importedAt && !liveTasks().length) setTimeout(() => toast('Empieza en ⚙︎ Ajustes: carga tu programación y tus calendarios', 5000), 600);
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // buscar versión nueva al abrir y al volver a la app
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || drag || modal.open) return; // primera instalación o en mitad de algo: no recargar
    reloaded = true; location.reload();
  });
}
