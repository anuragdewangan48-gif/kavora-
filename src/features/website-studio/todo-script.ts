/**
 * The To-Do template's script.js, kept as a standalone string so the template
 * is a real, editable Studio project. Written without template literals so it
 * can live safely inside this module's own template string.
 */
export const TODO_SCRIPT_JS = String.raw`/* Kavora Tasks — a calm, keyboard-friendly to-do app.
   State persists in localStorage when available; inside Kavora Studio's
   sandboxed interactive preview (opaque origin) it persists through the
   host storage bridge (postMessage), and as a last resort in memory. */
(function () {
  'use strict';

  var STORAGE_KEY = 'kavora-todo-v1';
  var DAY_MS = 86400000;

  /* ----------------------------- utilities ----------------------------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function uid(prefix) {
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dateKey(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayKey() { return dateKey(new Date()); }
  function shiftKey(key, days) {
    var p = key.split('-');
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    d.setDate(d.getDate() + days);
    return dateKey(d);
  }
  function keyToDate(key) {
    var p = key.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]);
  }
  function fmtDay(key) {
    return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(keyToDate(key));
  }
  function fmtShort(key) {
    return new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(keyToDate(key));
  }
  function dueLabel(key) {
    if (!key) return '';
    var t = todayKey();
    if (key < t) return 'Overdue · ' + fmtShort(key);
    if (key === t) return 'Today';
    if (key === shiftKey(t, 1)) return 'Tomorrow';
    return fmtShort(key);
  }
  function debounce(fn, ms) {
    var timer = null;
    return function () {
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, ms);
    };
  }

  /* ------------------------------ storage ------------------------------ */
  var memStore = {};
  var pendingRequests = {};
  var requestSeq = 0;
  var lsMode = null; /* null = unprobed, true = localStorage, false = bridge */

  function probeLocalStorage() {
    if (lsMode === null) {
      try {
        var probe = '__kavora_probe__';
        window.localStorage.setItem(probe, '1');
        window.localStorage.removeItem(probe);
        lsMode = true;
      } catch (e) {
        lsMode = false;
      }
    }
    return lsMode;
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'kavora-studio-storage-result') return;
    var respond = pendingRequests[data.id];
    if (respond) {
      delete pendingRequests[data.id];
      respond(data);
    }
  });

  function bridgeRequest(op, key, value) {
    return new Promise(function (resolve) {
      requestSeq += 1;
      var id = 'todo-' + requestSeq + '-' + Date.now();
      var settled = false;
      pendingRequests[id] = function (result) {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        window.parent.postMessage(
          { type: 'kavora-studio-storage', id: id, op: op, key: key, value: value },
          '*'
        );
      } catch (e) { /* fall through to the timeout/memory path below */ }
      window.setTimeout(function () {
        if (!settled) {
          settled = true;
          delete pendingRequests[id];
          resolve({ ok: false, value: Object.prototype.hasOwnProperty.call(memStore, key) ? memStore[key] : null });
        }
      }, 700);
    });
  }

  function storageGet(key) {
    if (probeLocalStorage()) {
      try { return Promise.resolve(window.localStorage.getItem(key)); } catch (e) { lsMode = false; }
    }
    return bridgeRequest('get', key).then(function (result) {
      return result && result.ok ? result.value : (key in memStore ? memStore[key] : null);
    });
  }

  function storageSet(key, value) {
    if (probeLocalStorage()) {
      try { window.localStorage.setItem(key, value); return; } catch (e) { lsMode = false; }
    }
    memStore[key] = value;
    bridgeRequest('set', key, value);
  }

  /* ------------------------------- state ------------------------------- */
  var LIST_COLORS = ['#5e6ad2', '#0e9f6e', '#d97706', '#d64545', '#0284c7', '#9333ea'];
  var PRIORITIES = ['', 'Low', 'Medium', 'High'];
  var PRIORITY_CLASS = ['', 'p-low', 'p-medium', 'p-high'];

  var state = null;
  var view = { type: 'today', listId: null };
  var searchText = '';
  var sortMode = 'manual';
  var showCompletedInScope = true;
  var editingTaskId = null;
  var listEditorTarget = null; /* null = creating, id = renaming */
  var pendingListColor = LIST_COLORS[0];

  function blankState() {
    return {
      version: 1,
      lists: [
        { id: 'list-personal', name: 'Personal', color: LIST_COLORS[0] },
        { id: 'list-work', name: 'Work', color: LIST_COLORS[1] },
      ],
      tasks: [],
    };
  }

  function makeTask(fields) {
    return {
      id: uid('task'),
      title: fields.title || '',
      notes: fields.notes || '',
      due: fields.due || null,
      priority: fields.priority || 0,
      listId: fields.listId || state.lists[0].id,
      important: Boolean(fields.important),
      done: Boolean(fields.done),
      createdAt: Date.now(),
      completedAt: fields.completedAt || null,
      subtasks: fields.subtasks || [],
    };
  }

  function seedState() {
    var s = blankState();
    state = s;
    var t = todayKey();
    var tasks = [
      makeTask({
        title: 'Send the invoice to Studio North',
        notes: 'Attach the signed scope and the April timesheet.',
        due: shiftKey(t, -1), priority: 3, listId: 'list-work', important: true,
      }),
      makeTask({
        title: 'Review the design brief for the reading room',
        notes: 'Focus on the entrance sequence and daylighting.',
        due: t, priority: 3, listId: 'list-work', important: true,
        subtasks: [
          { id: uid('sub'), title: 'Read the brief and constraints', done: true },
          { id: uid('sub'), title: 'Sketch three entrance options', done: true },
          { id: uid('sub'), title: 'Share a shortlist with Mara', done: false },
          { id: uid('sub'), title: 'Book the model-making slot', done: false },
        ],
      }),
      makeTask({ title: 'Water the plants', due: t, priority: 1 }),
      makeTask({
        title: 'Prepare slides for the client review',
        due: shiftKey(t, 1), priority: 3, listId: 'list-work',
        subtasks: [
          { id: uid('sub'), title: 'Pick twelve images', done: false },
          { id: uid('sub'), title: 'Write speaker notes', done: false },
        ],
      }),
      makeTask({ title: 'Buy oat milk, eggs and sourdough', due: shiftKey(t, 1), priority: 1 }),
      makeTask({ title: 'Renew the passport', due: shiftKey(t, 14), priority: 2, important: true }),
      makeTask({
        title: 'Read chapter 4 of The Making of Prince of Persia', priority: 1,
        notes: 'Inspiration for the studio library shelf.',
      }),
      makeTask({
        title: 'Clear the inbox to zero', due: t, priority: 2, done: true,
        completedAt: Date.now() - 3600000,
      }),
    ];
    s.tasks = tasks;
    return s;
  }

  function parseState(raw) {
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.lists) || !Array.isArray(parsed.tasks)) return null;
      parsed.lists = parsed.lists.filter(function (l) { return l && l.id && l.name; });
      if (!parsed.lists.length) return null;
      parsed.tasks = parsed.tasks.filter(function (task) {
        return task && task.id && typeof task.title === 'string';
      });
      parsed.tasks.forEach(function (task) {
        task.subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
        task.due = task.due || null;
        task.priority = task.priority >= 1 && task.priority <= 3 ? task.priority : 0;
        task.listId = parsed.lists.some(function (l) { return l.id === task.listId; })
          ? task.listId : parsed.lists[0].id;
      });
      return parsed;
    } catch (e) {
      return null;
    }
  }

  var persistSoon = debounce(function () {
    if (state) storageSet(STORAGE_KEY, JSON.stringify(state));
  }, 60);

  function persist() { persistSoon(); }

  /* ----------------------------- selectors ----------------------------- */
  function listById(id) {
    for (var i = 0; i < state.lists.length; i++) if (state.lists[i].id === id) return state.lists[i];
    return state.lists[0];
  }
  function taskById(id) {
    for (var i = 0; i < state.tasks.length; i++) if (state.tasks[i].id === id) return state.tasks[i];
    return null;
  }
  function matchesSearch(task) {
    if (!searchText) return true;
    var q = searchText.toLowerCase();
    if (task.title.toLowerCase().indexOf(q) !== -1) return true;
    if ((task.notes || '').toLowerCase().indexOf(q) !== -1) return true;
    return task.subtasks.some(function (s) { return s.title.toLowerCase().indexOf(q) !== -1; });
  }
  function inScope(task) {
    var t = todayKey();
    switch (view.type) {
      case 'today': return task.due !== null && task.due <= t;
      case 'upcoming': return task.due !== null && task.due > t;
      case 'all': return true;
      case 'completed': return true;
      case 'important': return task.important;
      case 'list': return task.listId === view.listId;
      default: return true;
    }
  }
  function visibleTasks() {
    var list = state.tasks.filter(function (task) { return inScope(task) && matchesSearch(task); });
    if (view.type === 'completed') {
      list = list.filter(function (task) { return task.done; });
      return sortTasks(list, true);
    }
    var open = sortTasks(list.filter(function (task) { return !task.done; }), false);
    var done = sortTasks(list.filter(function (task) { return task.done; }), false);
    return { open: open, done: done };
  }
  function sortTasks(list, completedView) {
    var copy = list.slice();
    if (sortMode === 'due') {
      copy.sort(function (a, b) {
        if (a.due === b.due) return 0;
        if (!a.due) return 1;
        if (!b.due) return -1;
        return a.due < b.due ? -1 : 1;
      });
    } else if (sortMode === 'priority') {
      copy.sort(function (a, b) { return b.priority - a.priority; });
    } else if (sortMode === 'created') {
      copy.sort(function (a, b) { return a.createdAt - b.createdAt; });
    } else if (completedView) {
      copy.sort(function (a, b) { return (b.completedAt || 0) - (a.completedAt || 0); });
    }
    return copy;
  }
  function counts() {
    var t = todayKey();
    var open = state.tasks.filter(function (task) { return !task.done; });
    return {
      today: open.filter(function (task) { return task.due !== null && task.due <= t; }).length,
      upcoming: open.filter(function (task) { return task.due !== null && task.due > t; }).length,
      all: open.length,
      completed: state.tasks.length - open.length,
      important: open.filter(function (task) { return task.important; }).length,
    };
  }
  function listCount(listId) {
    return state.tasks.filter(function (task) { return !task.done && task.listId === listId; }).length;
  }
  function viewTitle() {
    switch (view.type) {
      case 'today': return 'Today';
      case 'upcoming': return 'Upcoming';
      case 'all': return 'All Tasks';
      case 'completed': return 'Completed';
      case 'important': return 'Important';
      case 'list': return listById(view.listId).name;
      default: return 'Tasks';
    }
  }

  /* ------------------------------- icons ------------------------------- */
  var ICON = {
    star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.8l-6.1 3.4 1.4-6.8L2.2 9.7l6.9-.8z"/></svg>',
    flag: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4h11l-2 4 2 4H6v9z"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.3V21h3.7L17.8 9.9l-3.7-3.7zM20.7 7.1a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 7h12l-1 14H7zM4 7h16M10 7V4h4v3M9 11v6M12 11v6M15 11v6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    grip: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
    notes: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    complete: '<svg class="complete-svg" viewBox="0 0 24 24" aria-hidden="true">'
      + '<circle class="ring-track" cx="12" cy="12" r="9"></circle>'
      + '<circle class="ring-fill" cx="12" cy="12" r="9"></circle>'
      + '<circle class="ring-prog" cx="12" cy="12" r="9"></circle>'
      + '<path class="tick" d="M7.6 12.4l3 3L16.7 9"></path></svg>',
    subCheck: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  /* ------------------------------ rendering ----------------------------- */
  var els = {};

  function taskRow(task) {
    var justDone = task.done && task.completedAt && (Date.now() - task.completedAt < 1600);
    var list = listById(task.listId);
    var doneSubs = task.subtasks.filter(function (s) { return s.done; }).length;
    var overdue = !task.done && task.due !== null && task.due < todayKey();
    var meta = [];
    if (task.due) meta.push('<span class="due' + (overdue ? ' is-overdue' : '') + '">' + esc(dueLabel(task.due)) + '</span>');
    meta.push('<span class="list-tag"><span class="list-dot" style="background:' + esc(list.color) + '"></span>' + esc(list.name) + '</span>');
    if (task.subtasks.length) meta.push('<span class="sub-count">' + doneSubs + '/' + task.subtasks.length + '</span>');
    if (task.notes) meta.push('<span class="notes-icon" aria-hidden="true">' + ICON.notes + '</span>');

    return '<li class="task-row' + (task.done ? ' is-done' : '') + (justDone ? ' just-done' : '')
      + (editingTaskId === task.id ? ' is-editing' : '') + '" data-task-id="' + esc(task.id) + '" tabindex="0">'
      + '<span class="drag-handle" data-drag-handle title="Drag to reorder" aria-hidden="true">' + ICON.grip + '</span>'
      + '<button type="button" class="complete-btn" data-action="toggle-done" aria-pressed="' + task.done + '" '
      + 'aria-label="' + (task.done ? esc('Mark ' + task.title + ' not done') : esc('Mark ' + task.title + ' complete')) + '">'
      + ICON.complete + '</button>'
      + '<button type="button" class="task-main" data-action="open" aria-label="' + esc('Edit ' + task.title) + '">'
      + '<span class="task-title">' + esc(task.title) + '</span>'
      + '<span class="task-meta">' + meta.join('<span class="meta-sep" aria-hidden="true">·</span>') + '</span>'
      + '</button>'
      + (task.priority
        ? '<button type="button" class="priority-flag ' + PRIORITY_CLASS[task.priority] + '" data-action="cycle-priority" '
          + 'title="Priority: ' + PRIORITIES[task.priority] + ' — click to change" aria-label="Priority: ' + esc(PRIORITIES[task.priority]) + ', click to change">'
          + ICON.flag + '<span>' + PRIORITIES[task.priority] + '</span></button>'
        : '<button type="button" class="priority-flag priority-none" data-action="cycle-priority" title="Set priority" aria-label="No priority, click to set">'
          + ICON.flag + '</button>')
      + '<button type="button" class="icon-btn star-btn' + (task.important ? ' is-on' : '') + '" data-action="toggle-important" '
      + 'aria-pressed="' + task.important + '" aria-label="' + (task.important ? 'Remove importance' : 'Mark important') + '" title="Important">' + ICON.star + '</button>'
      + '<button type="button" class="icon-btn" data-action="open" aria-label="' + esc('Edit ' + task.title) + '" title="Edit details">' + ICON.pencil + '</button>'
      + '<button type="button" class="icon-btn danger" data-action="delete" aria-label="' + esc('Delete ' + task.title) + '" title="Delete">' + ICON.trash + '</button>'
      + '</li>';
  }

  function emptyState() {
    var copy = {
      today: ['Nothing due today', 'Enjoy the clear horizon, or plan what comes next.'],
      upcoming: ['Nothing upcoming', 'Add a task with a due date and it will appear here.'],
      all: ['No tasks yet', 'Add your first task below to get started.'],
      completed: ['Nothing completed yet', 'Finished tasks will collect here.'],
      important: ['Nothing marked important', 'Tap the star on any task to keep it here.'],
      list: ['This list is empty', 'Add a task and assign it to this list.'],
    };
    var pair = copy[view.type] || copy.all;
    return '<div class="empty-state"><p class="empty-title">' + pair[0] + '</p><p class="empty-copy">' + pair[1] + '</p></div>';
  }

  function groupUpcoming(open) {
    var groups = [];
    open.forEach(function (task) {
      var last = groups[groups.length - 1];
      if (!last || last.key !== task.due) {
        last = { key: task.due, label: task.due === shiftKey(todayKey(), 1) ? 'Tomorrow — ' + fmtDay(task.due) : fmtDay(task.due), tasks: [] };
        groups.push(last);
      }
      last.tasks.push(task);
    });
    return groups.map(function (group) {
      return '<h3 class="group-heading">' + esc(group.label) + '</h3><ul class="task-list">'
        + group.tasks.map(taskRow).join('') + '</ul>';
    }).join('');
  }

  function renderTasks() {
    var container = els.taskContainer;
    if (view.type === 'completed') {
      var allDone = visibleTasks();
      container.innerHTML = allDone.length
        ? '<ul class="task-list">' + allDone.map(taskRow).join('') + '</ul>'
        : emptyState();
      return;
    }
    var visible = visibleTasks();
    var html = '';
    if (visible.open.length) {
      html += view.type === 'upcoming' && sortMode !== 'manual'
        ? '<ul class="task-list">' + visible.open.map(taskRow).join('') + '</ul>'
        : view.type === 'upcoming'
          ? groupUpcoming(sortTasks(visible.open, false).slice().sort(function (a, b) {
              if (a.due === b.due) return 0;
              if (!a.due) return 1;
              if (!b.due) return -1;
              return a.due < b.due ? -1 : 1;
            }))
          : '<ul class="task-list">' + visible.open.map(taskRow).join('') + '</ul>';
    }
    if (visible.done.length) {
      html += '<button type="button" class="completed-toggle" id="completed-toggle" aria-expanded="'
        + String(showCompletedInScope) + '">'
        + (showCompletedInScope ? 'Completed · ' : 'Show completed · ') + visible.done.length + '</button>';
      if (showCompletedInScope) {
        html += '<ul class="task-list">' + visible.done.map(taskRow).join('') + '</ul>';
      }
    }
    container.innerHTML = html || emptyState();
  }

  function renderCounts() {
    var c = counts();
    $$('[data-count-for]').forEach(function (node) {
      var key = node.getAttribute('data-count-for');
      var singular = key.indexOf('list:') === 0;
      var value = singular ? listCount(key.slice(5)) : c[key];
      node.textContent = value > 0 ? String(value) : '';
      node.hidden = value === 0;
    });
    $$('.nav-item').forEach(function (node) {
      var type = node.getAttribute('data-view');
      var active = type === 'list' ? (view.type === 'list' && view.listId === node.getAttribute('data-list-id'))
        : view.type === type;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-current', active ? 'page' : 'false');
    });

    var t = todayKey();
    var todays = state.tasks.filter(function (task) { return task.due !== null && task.due <= t; });
    var todaysDone = todays.filter(function (task) { return task.done; }).length;
    var pct = todays.length ? Math.round((todaysDone / todays.length) * 100) : 0;
    var ring = $('#progress-ring');
    if (ring) {
      var circumference = 2 * Math.PI * 15.5;
      ring.style.strokeDashoffset = String(circumference * (1 - pct / 100));
    }
    var progressText = $('#progress-text');
    if (progressText) {
      progressText.textContent = todays.length
        ? todaysDone + ' of ' + todays.length + ' done today'
        : todaysDone + ' completed in total';
    }
  }

  function renderLists() {
    var wrap = $('#list-nav');
    wrap.innerHTML = state.lists.map(function (list) {
      var active = view.type === 'list' && view.listId === list.id;
      return '<div class="nav-item list-nav-item' + (active ? ' is-active' : '') + '" data-list-nav="' + esc(list.id) + '" role="button" tabindex="0" aria-current="' + active + '">'
        + '<span class="list-dot" style="background:' + esc(list.color) + '"></span>'
        + '<span class="nav-label">' + esc(list.name) + '</span>'
        + '<span class="nav-count" data-count-for="list:' + esc(list.id) + '"></span>'
        + '<span class="list-actions">'
        + '<button type="button" data-list-action="rename" data-list-id="' + esc(list.id) + '" aria-label="Rename list ' + esc(list.name) + '" title="Rename list">' + ICON.pencil + '</button>'
        + '<button type="button" data-list-action="delete" data-list-id="' + esc(list.id) + '" aria-label="Delete list ' + esc(list.name) + '" title="Delete list">' + ICON.trash + '</button>'
        + '</span></div>';
    }).join('');
  }

  function renderAll() {
    renderLists();
    renderCounts();
    renderTasks();
    if (editingTaskId) renderDrawer(false);
  }

  /* -------------------------------- toast ------------------------------- */
  var toastTimer = null;
  function showToast(message, actionLabel, onAction) {
    var toast = $('#toast');
    $('#toast-message').textContent = message;
    var button = $('#toast-action');
    button.hidden = !actionLabel;
    button.onclick = function () {
      hideToast();
      if (onAction) onAction();
    };
    toast.hidden = false;
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(hideToast, 5000);
  }
  function hideToast() {
    var toast = $('#toast');
    toast.classList.remove('is-visible');
    toast.hidden = true;
  }

  /* ------------------------------ mutations ------------------------------ */
  function addTask(title) {
    var task = makeTask({
      title: title,
      due: view.type === 'today' ? todayKey() : null,
      listId: view.type === 'list' ? view.listId : state.lists[0].id,
      important: view.type === 'important',
    });
    state.tasks.unshift(task);
    persist();
    renderAll();
    return task;
  }

  function toggleDone(task) {
    task.done = !task.done;
    task.completedAt = task.done ? Date.now() : null;
    persist();
    renderAll();
    if (editingTaskId === task.id) renderDrawer(false);
    if (task.done) {
      showToast('Completed: ' + task.title, 'Undo', function () { toggleDone(task); });
    }
  }

  function deleteTask(task) {
    var index = state.tasks.indexOf(task);
    state.tasks.splice(index, 1);
    if (editingTaskId === task.id) closeDrawer();
    persist();
    renderAll();
    showToast('Deleted: ' + task.title, 'Undo', function () {
      state.tasks.splice(Math.min(index, state.tasks.length), 0, task);
      persist();
      renderAll();
    });
  }

  function moveTask(taskId, direction) {
    var tasks = state.tasks;
    var from = -1;
    for (var i = 0; i < tasks.length; i++) if (tasks[i].id === taskId) from = i;
    if (from < 0) return;
    var to = from + direction;
    if (to < 0 || to >= tasks.length) return;
    var item = tasks.splice(from, 1)[0];
    tasks.splice(to, 0, item);
    persist();
    renderAll();
    var row = $('.task-row[data-task-id="' + taskId + '"]');
    if (row) row.focus();
  }

  function reorderBefore(draggedId, targetId) {
    var tasks = state.tasks;
    var from = -1; var to = -1;
    for (var i = 0; i < tasks.length; i++) {
      if (tasks[i].id === draggedId) from = i;
      if (tasks[i].id === targetId) to = i;
    }
    if (from < 0 || to < 0 || from === to) return;
    var item = tasks.splice(from, 1)[0];
    tasks.splice(to, 0, item);
    persist();
    renderAll();
  }

  /* ------------------------------- drawer ------------------------------- */
  function openDrawer(taskId) {
    editingTaskId = taskId;
    renderAll();
    els.drawer.hidden = false;
    els.drawer.classList.add('is-open');
    var title = $('#drawer-title');
    if (title) { title.focus(); title.select(); }
  }
  function closeDrawer() {
    editingTaskId = null;
    if (els.drawer) {
      els.drawer.classList.remove('is-open');
      els.drawer.hidden = true;
    }
    renderTasks();
    $$('.task-row.is-editing').forEach(function (n) { n.classList.remove('is-editing'); });
  }

  function renderDrawer(refocus) {
    var task = taskById(editingTaskId);
    if (!task) return;
    $('#drawer-title').value = task.title;
    $('#drawer-notes').value = task.notes || '';
    $('#drawer-due').value = task.due || '';
    $('#drawer-list').value = task.listId;
    $('#drawer-created').textContent = 'Created ' + new Intl.DateTimeFormat(undefined, {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(new Date(task.createdAt));

    $$('[data-priority-value]').forEach(function (node) {
      var value = +node.getAttribute('data-priority-value');
      node.classList.toggle('is-active', value === task.priority);
      node.setAttribute('aria-pressed', String(value === task.priority));
    });
    var imp = $('#drawer-important');
    imp.classList.toggle('is-on', task.important);
    imp.setAttribute('aria-pressed', String(task.important));

    var list = $('#drawer-subtasks');
    list.innerHTML = task.subtasks.map(function (sub) {
      return '<li class="subtask-row' + (sub.done ? ' is-done' : '') + '" data-sub-id="' + esc(sub.id) + '">'
        + '<button type="button" class="sub-check" data-sub-action="toggle" aria-pressed="' + sub.done + '" aria-label="' + esc('Toggle ' + sub.title) + '">' + ICON.subCheck + '</button>'
        + '<span class="sub-title">' + esc(sub.title) + '</span>'
        + '<button type="button" class="icon-btn danger small" data-sub-action="delete" aria-label="' + esc('Delete subtask ' + sub.title) + '">' + ICON.trash + '</button>'
        + '</li>';
    }).join('');
    $('#subtask-progress').textContent = task.subtasks.length
      ? task.subtasks.filter(function (s) { return s.done; }).length + ' of ' + task.subtasks.length + ' done'
      : '';
    if (refocus) {
      var row = $('.subtask-row.is-done:last-child .sub-check') || $('#drawer-title');
      if (row && row.focus) row.focus();
    }
  }

  function updateEditing(patch) {
    var task = taskById(editingTaskId);
    if (!task) return;
    Object.keys(patch).forEach(function (key) { task[key] = patch[key]; });
    persist();
    renderTasks();
    renderCounts();
  }

  /* -------------------------------- modal -------------------------------- */
  function openModal(id) {
    var modal = $('#modal');
    $$('.modal-panel').forEach(function (p) { p.hidden = p.id !== id; });
    modal.hidden = false;
    var first = $(id === 'list-modal' ? '#list-name-input' : '.modal-panel:not([hidden]) button, .modal-panel:not([hidden]) input');
    if (first && first.focus) first.focus();
  }
  function closeModal() { $('#modal').hidden = true; }

  /* ------------------------------- events ------------------------------- */
  function bindEvents() {
    /* view navigation */
    $$('.nav-item[data-view]').forEach(function (node) {
      node.addEventListener('click', function () {
        view = { type: node.getAttribute('data-view'), listId: null };
        $('#view-title').textContent = viewTitle();
        renderAll();
      });
    });

    /* custom lists */
    $('#list-nav').addEventListener('click', function (event) {
      var actionNode = event.target.closest('[data-list-action]');
      if (actionNode) {
        event.stopPropagation();
        var listId = actionNode.getAttribute('data-list-id');
        if (actionNode.getAttribute('data-list-action') === 'rename') startListEditor(listId);
        else askDeleteList(listId);
        return;
      }
      var row = event.target.closest('[data-list-nav]');
      if (row) {
        view = { type: 'list', listId: row.getAttribute('data-list-nav') };
        $('#view-title').textContent = viewTitle();
        renderAll();
      }
    });
    $('#list-nav').addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      var row = event.target.closest('[data-list-nav]');
      if (!row || event.target.closest('button')) return;
      event.preventDefault();
      view = { type: 'list', listId: row.getAttribute('data-list-nav') };
      $('#view-title').textContent = viewTitle();
      renderAll();
    });
    $('#add-list').addEventListener('click', function () { startListEditor(null); });

    /* composer */
    var composer = $('#composer-input');
    function submitComposer() {
      var title = composer.value.trim();
      if (!title) return;
      addTask(title);
      composer.value = '';
      composer.focus();
    }
    $('#composer-add').addEventListener('click', submitComposer);
    composer.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') submitComposer();
    });

    /* search + sort */
    $('#search-input').addEventListener('input', debounce(function (event) {
      searchText = event.target.value.trim();
      renderTasks();
    }, 120));
    $('#sort-select').addEventListener('change', function (event) {
      sortMode = event.target.value;
      renderTasks();
    });

    /* task rows (delegated) */
    var listRoot = els.taskContainer;
    listRoot.addEventListener('click', function (event) {
      if (event.target.id === 'completed-toggle') {
        showCompletedInScope = !showCompletedInScope;
        renderTasks();
        return;
      }
      var button = event.target.closest('[data-action]');
      var row = event.target.closest('.task-row');
      if (!row) return;
      var task = taskById(row.getAttribute('data-task-id'));
      if (!task) return;
      if (!button) { openDrawer(task.id); return; }
      var action = button.getAttribute('data-action');
      if (action === 'toggle-done') toggleDone(task);
      else if (action === 'open') openDrawer(task.id);
      else if (action === 'delete') deleteTask(task);
      else if (action === 'toggle-important') {
        task.important = !task.important;
        persist(); renderAll();
        if (editingTaskId === task.id) renderDrawer(false);
      } else if (action === 'cycle-priority') {
        task.priority = (task.priority + 1) % 4;
        persist(); renderAll();
        if (editingTaskId === task.id) renderDrawer(false);
      }
    });

    listRoot.addEventListener('keydown', function (event) {
      var row = event.target.closest('.task-row');
      if (!row) return;
      var id = row.getAttribute('data-task-id');
      if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); moveTask(id, -1); }
      if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); moveTask(id, 1); }
      if (event.key === 'Enter' && event.target === row) { event.preventDefault(); openDrawer(id); }
      if ((event.key === ' ' || event.key === 'Spacebar') && event.target === row) {
        event.preventDefault();
        var task = taskById(id);
        if (task) toggleDone(task);
      }
    });

    /* drag and drop ordering */
    var draggedId = null;
    listRoot.addEventListener('pointerdown', function (event) {
      var handle = event.target.closest('[data-drag-handle]');
      if (!handle) return;
      var row = handle.closest('.task-row');
      if (row) row.draggable = true;
    });
    listRoot.addEventListener('dragstart', function (event) {
      var row = event.target.closest('.task-row');
      if (!row) return;
      draggedId = row.getAttribute('data-task-id');
      row.classList.add('is-dragging');
      try { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', draggedId); } catch (e) {}
    });
    listRoot.addEventListener('dragover', function (event) {
      if (!draggedId) return;
      event.preventDefault();
      $$('.task-row.is-drop-target').forEach(function (n) { n.classList.remove('is-drop-target'); });
      var row = event.target.closest('.task-row');
      if (row && row.getAttribute('data-task-id') !== draggedId) row.classList.add('is-drop-target');
    });
    listRoot.addEventListener('drop', function (event) {
      event.preventDefault();
      var row = event.target.closest('.task-row');
      if (row && draggedId) reorderBefore(draggedId, row.getAttribute('data-task-id'));
      draggedId = null;
    });
    listRoot.addEventListener('dragend', function () {
      draggedId = null;
      $$('.task-row.is-dragging, .task-row.is-drop-target, .task-row[draggable="true"]').forEach(function (n) {
        n.classList.remove('is-dragging', 'is-drop-target');
        n.draggable = false;
      });
    });

    /* drawer */
    $('#drawer-close').addEventListener('click', closeDrawer);
    $('#drawer-title').addEventListener('input', function (event) {
      updateEditing({ title: event.target.value });
    });
    $('#drawer-notes').addEventListener('input', debounce(function (event) {
      updateEditing({ notes: event.target.value });
    }, 200));
    $('#drawer-due').addEventListener('change', function (event) {
      updateEditing({ due: event.target.value || null });
    });
    $$('[data-due-quick]').forEach(function (node) {
      node.addEventListener('click', function () {
        var quick = node.getAttribute('data-due-quick');
        var value = quick === 'today' ? todayKey() : quick === 'tomorrow' ? shiftKey(todayKey(), 1) : '';
        $('#drawer-due').value = value;
        updateEditing({ due: value || null });
      });
    });
    $$('[data-priority-value]').forEach(function (node) {
      node.addEventListener('click', function () {
        updateEditing({ priority: +node.getAttribute('data-priority-value') });
        renderDrawer(false);
      });
    });
    $('#drawer-important').addEventListener('click', function () {
      var task = taskById(editingTaskId);
      if (!task) return;
      updateEditing({ important: !task.important });
      renderDrawer(false);
    });
    $('#drawer-list').addEventListener('change', function (event) {
      updateEditing({ listId: event.target.value });
    });
    $('#drawer-delete').addEventListener('click', function () {
      var task = taskById(editingTaskId);
      if (task) deleteTask(task);
    });
    $('#subtask-add-form').addEventListener('submit', function (event) {
      event.preventDefault();
      var input = $('#subtask-input');
      var title = input.value.trim();
      var task = taskById(editingTaskId);
      if (!title || !task) return;
      task.subtasks.push({ id: uid('sub'), title: title, done: false });
      input.value = '';
      persist();
      renderDrawer(false);
      renderTasks();
      input.focus();
    });
    $('#drawer-subtasks').addEventListener('click', function (event) {
      var button = event.target.closest('[data-sub-action]');
      var row = event.target.closest('.subtask-row');
      var task = taskById(editingTaskId);
      if (!button || !row || !task) return;
      var subId = row.getAttribute('data-sub-id');
      if (button.getAttribute('data-sub-action') === 'toggle') {
        task.subtasks.forEach(function (s) { if (s.id === subId) s.done = !s.done; });
      } else {
        task.subtasks = task.subtasks.filter(function (s) { return s.id !== subId; });
      }
      persist();
      renderDrawer(false);
      renderTasks();
    });

    /* list editor modal */
    $('#list-save').addEventListener('click', saveListEditor);
    $('#list-cancel').addEventListener('click', closeModal);
    $('#list-name-input').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); saveListEditor(); }
    });
    $$('[data-list-color]').forEach(function (node) {
      node.addEventListener('click', function () {
        pendingListColor = node.getAttribute('data-list-color');
        $$('[data-list-color]').forEach(function (n) {
          n.classList.toggle('is-active', n === node);
        });
      });
    });
    $('#list-delete-confirm').addEventListener('click', function () {
      var listId = $('#list-delete-name').getAttribute('data-confirm-list-id');
      closeModal();
      performDeleteList(listId);
    });
    $('#list-delete-cancel').addEventListener('click', closeModal);

    /* shortcuts */
    $('#shortcuts-open').addEventListener('click', function () { openModal('shortcuts-modal'); });
    $('#shortcuts-close').addEventListener('click', closeModal);
    $('#modal').addEventListener('click', function (event) {
      if (event.target === event.currentTarget) closeModal();
    });
    $('#toast-dismiss').addEventListener('click', hideToast);

    document.addEventListener('keydown', function (event) {
      var target = event.target;
      var typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      if (event.key === 'Escape') {
        if (!$('#modal').hidden) closeModal();
        else if (editingTaskId) closeDrawer();
        return;
      }
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '/') {
        event.preventDefault();
        $('#search-input').focus();
        $('#search-input').select();
      } else if (event.key === 'n') {
        event.preventDefault();
        $('#composer-input').focus();
      } else if (event.key === '?') {
        openModal('shortcuts-modal');
      } else if (['1', '2', '3', '4', '5'].indexOf(event.key) !== -1) {
        var types = ['today', 'upcoming', 'all', 'completed', 'important'];
        view = { type: types[+event.key - 1], listId: null };
        $('#view-title').textContent = viewTitle();
        renderAll();
      }
    });
  }

  /* ---------------------------- list editing ---------------------------- */
  function startListEditor(listId) {
    listEditorTarget = listId;
    var isNew = !listId;
    $('#list-modal-title').textContent = isNew ? 'New list' : 'Rename list';
    var list = isNew ? null : listById(listId);
    $('#list-name-input').value = list ? list.name : '';
    pendingListColor = list ? list.color : LIST_COLORS[0];
    $$('[data-list-color]').forEach(function (node) {
      node.classList.toggle('is-active', node.getAttribute('data-list-color') === pendingListColor);
    });
    openModal('list-modal');
  }

  function saveListEditor() {
    var name = $('#list-name-input').value.trim().slice(0, 60);
    if (!name) { $('#list-name-input').focus(); return; }
    if (listEditorTarget) {
      var list = listById(listEditorTarget);
      list.name = name;
      list.color = pendingListColor;
      if (view.type === 'list' && view.listId === list.id) $('#view-title').textContent = list.name;
    } else {
      var created = { id: uid('list'), name: name, color: pendingListColor };
      state.lists.push(created);
      view = { type: 'list', listId: created.id };
      $('#view-title').textContent = created.name;
    }
    closeModal();
    refreshDrawerListOptions();
    persist();
    renderAll();
  }

  function askDeleteList(listId) {
    var list = listById(listId);
    $('#list-delete-name').textContent = '"' + list.name + '"';
    $('#list-delete-name').setAttribute('data-confirm-list-id', listId);
    $('#list-delete-copy').textContent = state.lists.length <= 1
      ? 'This is your last list, so it cannot be deleted. Rename it instead.'
      : 'Its tasks will move to "' + state.lists.filter(function (l) { return l.id !== listId; })[0].name + '". This cannot be undone.';
    $('#list-delete-confirm').disabled = state.lists.length <= 1;
    openModal('list-delete-modal');
  }

  function performDeleteList(listId) {
    if (!listId || state.lists.length <= 1) return;
    var remaining = state.lists.filter(function (l) { return l.id !== listId; });
    state.lists = remaining;
    state.tasks.forEach(function (task) {
      if (task.listId === listId) task.listId = remaining[0].id;
    });
    if (view.type === 'list' && view.listId === listId) {
      view = { type: 'today', listId: null };
      $('#view-title').textContent = viewTitle();
    }
    refreshDrawerListOptions();
    persist();
    renderAll();
    showToast('List deleted.', null, null);
  }

  function refreshDrawerListOptions() {
    var select = $('#drawer-list');
    var current = select.value;
    select.innerHTML = state.lists.map(function (list) {
      return '<option value="' + esc(list.id) + '">' + esc(list.name) + '</option>';
    }).join('');
    select.value = current && listById(current).id === current ? current : state.lists[0].id;
  }

  /* --------------------------------- init --------------------------------- */
  function init() {
    els.taskContainer = $('#task-container');
    els.drawer = $('#drawer');

    storageGet(STORAGE_KEY).then(function (raw) {
      var parsed = raw ? parseState(raw) : null;
      state = parsed || seedState();
      if (!parsed) storageSet(STORAGE_KEY, JSON.stringify(state));
      refreshDrawerListOptions();
      $('#view-title').textContent = viewTitle();
      $('#subtitle-date').textContent = fmtDay(todayKey());
      bindEvents();
      renderAll();
      document.body.classList.add('is-ready');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;
