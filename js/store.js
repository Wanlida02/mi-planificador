// Estado de la app, persistencia local y fusión con la copia de Google Drive.
const KEY = 'cfs.state.v1';
const listeners = new Set();

export const CATEGORIES = ['Trabajo', 'Casa', 'Luna/Familia', 'Personal'];
export const PRIORITIES = [
  { id: 'alta', label: 'Alta' }, { id: 'media', label: 'Media' }, { id: 'baja', label: 'Baja' }, { id: '', label: 'Sin clasificar' },
];

const defaults = () => ({
  tasks: {},
  projects: {},
  vac: { entries: {}, workday: 450, holidays: { nacional: [], local: [], senasa: [] }, importedAt: 0, fileName: '' },
  work: { events: [], fileName: '', importedAt: 0 },
  // cambios a mano sobre la programación (van encima del Excel; las importaciones no los tocan)
  workEdits: {},
  settings: {
    feeds: [], proxy: '', initials: 'FS', dayStart: 6, dayEnd: 23,
    tripStart: '07:00', tripEnd: '17:00', dayWorkStart: '07:00', dayWorkEnd: '15:00',
  },
  settingsUpdatedAt: 0,
});

export const state = load();

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s) { const d = defaults(); return { ...d, ...s, projects: s.projects || {}, workEdits: s.workEdits || {}, vac: { ...d.vac, ...(s.vac || {}) }, settings: { ...d.settings, ...s.settings }, work: { ...d.work, ...s.work } }; }
  } catch {}
  return defaults();
}

export function save({ sync = true } = {}) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
  for (const fn of listeners) fn({ sync });
}
export function onChange(fn) { listeners.add(fn); }

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function liveTasks() { return Object.values(state.tasks).filter((t) => !t.deleted); }

export function upsertTask(patch) {
  const id = patch.id || uid();
  const prev = state.tasks[id] || { id, title: '', notes: '', date: null, start: null, duration: 60, done: false, priority: '', category: '', due: '', order: Date.now(), createdAt: Date.now() };
  state.tasks[id] = { ...prev, ...patch, id, updatedAt: Date.now() };
  save();
  return state.tasks[id];
}
export function deleteTask(id) {
  if (!state.tasks[id]) return;
  state.tasks[id] = { id, deleted: true, updatedAt: Date.now() };
  save();
}
export const PROJECT_COLORS = ['aqua', 'violet', 'yellow', 'magenta', 'green', 'gray'];
export function liveProjects() { return Object.values(state.projects).filter((p) => !p.deleted).sort((a, b) => (a.order || 0) - (b.order || 0)); }
export function upsertProject(patch) {
  const id = patch.id || uid();
  const used = liveProjects().map((p) => p.color);
  const prev = state.projects[id] || { id, name: '', color: PROJECT_COLORS.find((c) => !used.includes(c)) || 'gray', weeklyHours: 0, order: Date.now(), createdAt: Date.now() };
  state.projects[id] = { ...prev, ...patch, id, updatedAt: Date.now() };
  save();
  return state.projects[id];
}
export function deleteProject(id) {
  if (!state.projects[id]) return;
  state.projects[id] = { id, deleted: true, updatedAt: Date.now() };
  save();
}
export function updateSettings(patch) {
  Object.assign(state.settings, patch);
  state.settingsUpdatedAt = Date.now();
  save();
}
/** Cambios a mano del trabajo: op 'add' (día añadido), 'remove' (ya no trabajo) o 'change' (otro horario). */
export function liveWorkEdits() { return Object.values(state.workEdits).filter((e) => !e.deleted); }
export function upsertWorkEdit(patch, { silent = false } = {}) {
  const id = patch.id || uid();
  state.workEdits[id] = { createdAt: Date.now(), ...(state.workEdits[id]?.deleted ? {} : state.workEdits[id]), ...patch, id, deleted: false, updatedAt: Date.now() };
  if (!silent) save();
  return state.workEdits[id];
}
export function deleteWorkEdit(id, { silent = false } = {}) {
  if (!state.workEdits[id] || state.workEdits[id].deleted) return;
  state.workEdits[id] = { id, deleted: true, updatedAt: Date.now() };
  if (!silent) save();
}
export function setWork(work) { state.work = { ...work }; save(); }
export function setVac(vac) { state.vac = { ...vac, importedAt: Date.now() }; save(); }

/** Fusión con datos remotos (Drive): por tarea gana la última modificación. */
export function mergeRemote(remote) {
  if (!remote) return false;
  let changed = false;
  for (const [id, rt] of Object.entries(remote.tasks || {})) {
    const lt = state.tasks[id];
    if (!lt || (rt.updatedAt || 0) > (lt.updatedAt || 0)) { state.tasks[id] = rt; changed = true; }
  }
  for (const [id, rp] of Object.entries(remote.projects || {})) {
    const lp = state.projects[id];
    if (!lp || (rp.updatedAt || 0) > (lp.updatedAt || 0)) { state.projects[id] = rp; changed = true; }
  }
  for (const [id, re] of Object.entries(remote.workEdits || {})) {
    const le = state.workEdits[id];
    if (!le || (re.updatedAt || 0) > (le.updatedAt || 0)) { state.workEdits[id] = re; changed = true; }
  }
  if ((remote.vac?.importedAt || 0) > (state.vac?.importedAt || 0)) { state.vac = remote.vac; changed = true; }
  if ((remote.work?.importedAt || 0) > (state.work.importedAt || 0)) { state.work = remote.work; changed = true; }
  if ((remote.settingsUpdatedAt || 0) > (state.settingsUpdatedAt || 0)) {
    state.settings = { ...state.settings, ...remote.settings }; state.settingsUpdatedAt = remote.settingsUpdatedAt; changed = true;
  }
  // purgar papelera de más de 60 días
  const cutoff = Date.now() - 60 * 86400000;
  for (const [id, t] of Object.entries(state.tasks)) if (t.deleted && t.updatedAt < cutoff) delete state.tasks[id];
  for (const [id, e] of Object.entries(state.workEdits)) if (e.deleted && e.updatedAt < cutoff) delete state.workEdits[id];
  if (changed) save({ sync: false });
  return changed;
}

export function exportable() { return JSON.parse(JSON.stringify(state)); }
