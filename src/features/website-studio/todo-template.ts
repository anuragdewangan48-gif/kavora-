import type { StudioFile, WebsiteProject } from './types';
import { languageForPath } from './model';
import { TODO_SCRIPT_JS } from './todo-script';

/**
 * The premium To-Do app template. It is a genuine Studio project: open it,
 * edit its files, ask the AI assistant to restyle it, export the standalone
 * HTML, or run it in the interactive preview where the host storage bridge
 * persists tasks across refreshes.
 */
const TODO_INDEX_HTML = String.raw`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="Kavora Tasks — a calm, premium to-do list." />
    <title>Tasks</title>
  </head>
  <body data-kavora-template="todo">
    <div class="app">
      <aside class="sidebar" aria-label="Task views and lists">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true"></span>
          <span class="brand-name">Tasks</span>
          <button type="button" class="shortcuts-btn" id="shortcuts-open" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">?</button>
        </div>

        <nav class="nav-group" aria-label="Views">
          <button type="button" class="nav-item" data-view="today">
            <span class="nav-label">Today</span><span class="nav-count" data-count-for="today"></span>
          </button>
          <button type="button" class="nav-item" data-view="upcoming">
            <span class="nav-label">Upcoming</span><span class="nav-count" data-count-for="upcoming"></span>
          </button>
          <button type="button" class="nav-item" data-view="all">
            <span class="nav-label">All Tasks</span><span class="nav-count" data-count-for="all"></span>
          </button>
          <button type="button" class="nav-item" data-view="completed">
            <span class="nav-label">Completed</span><span class="nav-count" data-count-for="completed"></span>
          </button>
          <button type="button" class="nav-item" data-view="important">
            <span class="nav-label">Important</span><span class="nav-count" data-count-for="important"></span>
          </button>
        </nav>

        <div class="sidebar-section">
          <div class="sidebar-section-head">
            <span>Lists</span>
            <button type="button" id="add-list" title="New list" aria-label="Create a new list">+</button>
          </div>
          <div id="list-nav" class="list-nav"></div>
        </div>

        <div class="progress-card">
          <svg class="progress-ring" viewBox="0 0 36 36" aria-hidden="true">
            <circle class="ring-bg" cx="18" cy="18" r="15.5"></circle>
            <circle class="ring-value" id="progress-ring" cx="18" cy="18" r="15.5"></circle>
          </svg>
          <p id="progress-text">—</p>
        </div>
        <p class="sidebar-foot">Press <kbd>n</kbd> for a new task, <kbd>/</kbd> to search.</p>
      </aside>

      <main class="main">
        <header class="main-head">
          <div>
            <h1 id="view-title">Today</h1>
            <p class="subtitle" id="subtitle-date"></p>
          </div>
          <div class="toolbar">
            <label class="search-box">
              <span class="sr-only">Search tasks</span>
              <input id="search-input" type="search" placeholder="Search tasks" autocomplete="off" />
            </label>
            <label class="sr-only" for="sort-select">Sort tasks</label>
            <select id="sort-select" class="sort-select" title="Sort tasks">
              <option value="manual">Manual order</option>
              <option value="due">Due date</option>
              <option value="priority">Priority</option>
              <option value="created">Date added</option>
            </select>
          </div>
        </header>

        <div id="task-container" class="task-container">
          <div class="empty-state"><p class="empty-title">Loading tasks…</p></div>
        </div>

        <form class="composer" id="composer-form" onsubmit="return false">
          <input id="composer-input" type="text" maxlength="300" placeholder="Add a task and press Enter" autocomplete="off" aria-label="New task title" />
          <button type="button" id="composer-add">Add task</button>
        </form>
      </main>

      <aside class="drawer" id="drawer" aria-label="Task details" hidden>
        <header class="drawer-head">
          <span>Task details</span>
          <button type="button" id="drawer-close" aria-label="Close details">×</button>
        </header>
        <input id="drawer-title" type="text" maxlength="300" aria-label="Task title" />
        <label class="field-label" for="drawer-notes">Notes</label>
        <textarea id="drawer-notes" rows="4" maxlength="4000" placeholder="Add context, links, or anything that matters…" aria-label="Task notes"></textarea>

        <fieldset class="field">
          <legend>Due date</legend>
          <div class="due-row">
            <input id="drawer-due" type="date" aria-label="Due date" />
            <button type="button" data-due-quick="today">Today</button>
            <button type="button" data-due-quick="tomorrow">Tomorrow</button>
            <button type="button" data-due-quick="none">None</button>
          </div>
        </fieldset>

        <fieldset class="field">
          <legend>Priority</legend>
          <div class="priority-row" role="group" aria-label="Priority">
            <button type="button" data-priority-value="0" aria-pressed="true">None</button>
            <button type="button" data-priority-value="1" aria-pressed="false">Low</button>
            <button type="button" data-priority-value="2" aria-pressed="false">Medium</button>
            <button type="button" data-priority-value="3" aria-pressed="false">High</button>
          </div>
        </fieldset>

        <div class="field-row">
          <div class="field">
            <label class="field-label" for="drawer-list">List</label>
            <select id="drawer-list"></select>
          </div>
          <button type="button" id="drawer-important" class="important-toggle" aria-pressed="false">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.8l-6.1 3.4 1.4-6.8L2.2 9.7l6.9-.8z"/></svg>
            <span>Important</span>
          </button>
        </div>

        <div class="field">
          <span class="field-label">Subtasks <span id="subtask-progress" class="subtask-progress"></span></span>
          <ul id="drawer-subtasks" class="subtask-list"></ul>
          <form id="subtask-add-form" class="subtask-add" onsubmit="return false">
            <input id="subtask-input" type="text" maxlength="300" placeholder="Add a subtask and press Enter" autocomplete="off" aria-label="New subtask" />
            <button type="submit">Add</button>
          </form>
        </div>

        <footer class="drawer-foot">
          <span id="drawer-created" class="created-line"></span>
          <button type="button" id="drawer-delete" class="danger-text">Delete task</button>
        </footer>
      </aside>

      <div class="modal-backdrop" id="modal" hidden>
        <section class="modal-panel" id="list-modal" role="dialog" aria-modal="true" aria-labelledby="list-modal-title" hidden>
          <h2 id="list-modal-title">New list</h2>
          <label class="field-label" for="list-name-input">List name</label>
          <input id="list-name-input" type="text" maxlength="60" placeholder="e.g. Errands" autocomplete="off" />
          <span class="field-label">Color</span>
          <div class="color-row" role="group" aria-label="List color">
            <button type="button" data-list-color="#5e6ad2" style="--dot:#5e6ad2" aria-label="Indigo"></button>
            <button type="button" data-list-color="#0e9f6e" style="--dot:#0e9f6e" aria-label="Green"></button>
            <button type="button" data-list-color="#d97706" style="--dot:#d97706" aria-label="Amber"></button>
            <button type="button" data-list-color="#d64545" style="--dot:#d64545" aria-label="Red"></button>
            <button type="button" data-list-color="#0284c7" style="--dot:#0284c7" aria-label="Blue"></button>
            <button type="button" data-list-color="#9333ea" style="--dot:#9333ea" aria-label="Purple"></button>
          </div>
          <div class="modal-actions">
            <button type="button" id="list-cancel" class="btn-ghost">Cancel</button>
            <button type="button" id="list-save" class="btn-primary">Save list</button>
          </div>
        </section>

        <section class="modal-panel" id="list-delete-modal" role="dialog" aria-modal="true" aria-labelledby="list-delete-title" hidden>
          <h2 id="list-delete-title">Delete list <span id="list-delete-name"></span>?</h2>
          <p id="list-delete-copy" class="modal-copy"></p>
          <div class="modal-actions">
            <button type="button" id="list-delete-cancel" class="btn-ghost">Keep list</button>
            <button type="button" id="list-delete-confirm" class="btn-danger">Delete list</button>
          </div>
        </section>

        <section class="modal-panel" id="shortcuts-modal" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" hidden>
          <h2 id="shortcuts-title">Keyboard shortcuts</h2>
          <dl class="shortcut-list">
            <div><dt><kbd>n</kbd></dt><dd>New task</dd></div>
            <div><dt><kbd>/</kbd></dt><dd>Search tasks</dd></div>
            <div><dt><kbd>1</kbd>–<kbd>5</kbd></dt><dd>Switch view (Today, Upcoming, All, Completed, Important)</dd></div>
            <div><dt><kbd>Enter</kbd> on a task</dt><dd>Open details</dd></div>
            <div><dt><kbd>Space</kbd> on a task</dt><dd>Complete or reopen</dd></div>
            <div><dt><kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd></dt><dd>Reorder task</dd></div>
            <div><dt><kbd>Esc</kbd></dt><dd>Close details or dialog</dd></div>
            <div><dt><kbd>?</kbd></dt><dd>This shortcuts list</dd></div>
          </dl>
          <div class="modal-actions"><button type="button" id="shortcuts-close" class="btn-primary">Done</button></div>
        </section>
      </div>

      <div class="toast" id="toast" role="status" hidden>
        <span id="toast-message"></span>
        <button type="button" id="toast-action">Undo</button>
        <button type="button" id="toast-dismiss" aria-label="Dismiss">×</button>
      </div>
    </div>
  </body>
</html>`;

const TODO_STYLES_CSS = String.raw`/* Kavora Tasks — restrained neutrals, one accent (indigo). */
:root {
  --bg: #f6f6f4;
  --surface: #ffffff;
  --surface-2: #f0f0ec;
  --ink: #1c1e21;
  --ink-2: #5c6066;
  --ink-3: #9a9ea6;
  --line: #e5e4df;
  --line-strong: #d8d7d0;
  --accent: #5e6ad2;
  --accent-ink: #4653b8;
  --accent-soft: #eceefc;
  --danger: #c93a3a;
  --warn: #b45309;
  --radius: 14px;
  --shadow: 0 1px 2px rgba(20, 20, 30, .05), 0 8px 28px rgba(20, 20, 30, .06);
  --drawer-shadow: -12px 0 40px rgba(20, 20, 30, .10);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font-size: 15px; line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
input, select, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
kbd {
  font-family: inherit; font-size: 11px; padding: 1px 6px; border-radius: 5px;
  border: 1px solid var(--line-strong); border-bottom-width: 2px; background: var(--surface); color: var(--ink-2);
}

.app { display: grid; grid-template-columns: 248px minmax(0, 1fr); height: 100dvh; }

/* ------------------------------- sidebar ------------------------------- */
.sidebar {
  display: flex; flex-direction: column; gap: 22px;
  padding: 22px 14px 16px; border-right: 1px solid var(--line);
  background: linear-gradient(180deg, #fbfbfa, var(--bg));
  overflow-y: auto;
}
.brand { display: flex; align-items: center; gap: 10px; padding: 0 8px; }
.brand-mark {
  width: 22px; height: 22px; border-radius: 7px; background: var(--accent);
  box-shadow: inset 0 0 0 2px rgba(255,255,255,.25);
  position: relative;
}
.brand-mark::after {
  content: ""; position: absolute; inset: 5px 6px;
  border-left: 2px solid #fff; border-bottom: 2px solid #fff; transform: rotate(-45deg) scaleY(.8);
}
.brand-name { font-size: 16px; font-weight: 650; letter-spacing: -.01em; }
.shortcuts-btn {
  margin-left: auto; width: 24px; height: 24px; border-radius: 50%;
  border: 1px solid var(--line-strong); color: var(--ink-2); font-size: 13px; line-height: 1;
}
.shortcuts-btn:hover { border-color: var(--accent); color: var(--accent); }

.nav-group { display: flex; flex-direction: column; gap: 2px; }
.nav-item, .list-nav-item {
  display: flex; align-items: center; gap: 9px; width: 100%;
  padding: 7px 10px; border-radius: 9px; text-align: left;
  color: var(--ink-2); font-weight: 500; transition: background .15s, color .15s;
}
.nav-item:hover, .list-nav-item:hover { background: var(--surface-2); color: var(--ink); }
.nav-item.is-active, .list-nav-item.is-active { background: var(--accent-soft); color: var(--accent-ink); }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-count {
  font-size: 12px; font-weight: 600; color: var(--ink-3);
  background: var(--surface-2); border-radius: 999px; padding: 0 7px; line-height: 18px;
}
.nav-item.is-active .nav-count { background: var(--surface); color: var(--accent-ink); }
.nav-count[hidden] { display: none; }
.list-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }

.sidebar-section-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 0 10px 6px; font-size: 11px; font-weight: 650;
  letter-spacing: .09em; text-transform: uppercase; color: var(--ink-3);
}
.sidebar-section-head button { font-size: 16px; line-height: 1; color: var(--ink-3); padding: 2px 6px; border-radius: 6px; }
.sidebar-section-head button:hover { color: var(--accent); background: var(--accent-soft); }
.list-nav { display: flex; flex-direction: column; gap: 2px; }
.list-actions { display: none; gap: 2px; }
.list-nav-item:hover .list-actions, .list-nav-item.is-active .list-actions { display: inline-flex; }
.list-actions button { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 6px; color: var(--ink-3); }
.list-actions button:hover { color: var(--ink); background: var(--surface); }
.list-actions svg { width: 13px; height: 13px; fill: currentColor; }

.progress-card {
  margin-top: auto; display: flex; align-items: center; gap: 12px;
  padding: 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface);
}
.progress-ring { width: 40px; height: 40px; transform: rotate(-90deg); flex: none; }
.progress-ring circle { fill: none; stroke-width: 3.4; }
.progress-ring .ring-bg { stroke: var(--surface-2); }
.progress-ring .ring-value {
  stroke: var(--accent); stroke-linecap: round; stroke-dasharray: 97.4; stroke-dashoffset: 97.4;
  transition: stroke-dashoffset .7s cubic-bezier(.22, 1, .36, 1);
}
.progress-card p { margin: 0; font-size: 13px; color: var(--ink-2); font-weight: 550; }
.sidebar-foot { margin: 0; padding: 0 10px; font-size: 12px; color: var(--ink-3); }

/* --------------------------------- main --------------------------------- */
.main { display: flex; flex-direction: column; min-width: 0; height: 100dvh; }
.main-head {
  display: flex; align-items: flex-end; justify-content: space-between; gap: 20px;
  padding: 30px 34px 14px; flex-wrap: wrap;
}
.main-head h1 { margin: 0; font-size: 30px; font-weight: 700; letter-spacing: -.03em; }
.subtitle { margin: 3px 0 0; color: var(--ink-3); font-size: 13px; }
.toolbar { display: flex; gap: 8px; align-items: center; }
.search-box input {
  width: 210px; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--line);
  background: var(--surface); font-size: 14px;
}
.search-box input::placeholder { color: var(--ink-3); }
.sort-select {
  padding: 8px 10px; border-radius: 10px; border: 1px solid var(--line);
  background: var(--surface); font-size: 14px; color: var(--ink-2);
}

.task-container { flex: 1; overflow-y: auto; padding: 6px 34px 20px; }
.group-heading {
  margin: 22px 4px 8px; font-size: 12px; font-weight: 650; letter-spacing: .08em;
  text-transform: uppercase; color: var(--ink-3);
}
.task-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.task-row {
  display: flex; align-items: center; gap: 6px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
  padding: 9px 10px 9px 6px; transition: border-color .15s, box-shadow .15s, opacity .3s;
}
.task-row:hover { border-color: var(--line-strong); box-shadow: var(--shadow); }
.task-row.is-dragging { opacity: .45; }
.task-row.is-drop-target { border-color: var(--accent); box-shadow: 0 -2px 0 var(--accent); }
.task-row.is-editing { border-color: var(--accent); }
.drag-handle {
  display: grid; place-items: center; width: 20px; height: 30px; flex: none;
  color: var(--ink-3); cursor: grab; opacity: 0; transition: opacity .15s;
}
.task-row:hover .drag-handle, .task-row:focus-visible .drag-handle { opacity: 1; }
.drag-handle svg { width: 14px; height: 14px; fill: currentColor; }

.task-main {
  flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 1px;
  padding: 2px 4px; text-align: left; border-radius: 8px;
}
.task-title {
  font-weight: 550; font-size: 15px; position: relative; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.task-row.is-done .task-title { color: var(--ink-3); }
.task-row.is-done .task-title::after {
  content: ""; position: absolute; left: 0; right: 0; top: 54%;
  border-top: 1.5px solid var(--ink-3);
}
.task-row.just-done .task-title::after { animation: strike .45s .25s ease both; transform-origin: left; }
@keyframes strike { from { transform: scaleX(0); } to { transform: scaleX(1); } }
.task-meta { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--ink-3); flex-wrap: wrap; }
.meta-sep { opacity: .6; }
.task-meta .due.is-overdue { color: var(--danger); font-weight: 600; }
.list-tag { display: inline-flex; align-items: center; gap: 5px; }
.notes-icon svg { width: 14px; height: 14px; vertical-align: -2px; }

.icon-btn {
  width: 30px; height: 30px; flex: none; display: grid; place-items: center;
  border-radius: 8px; color: var(--ink-3); opacity: 0; transition: opacity .15s, color .15s, background .15s;
}
.task-row:hover .icon-btn, .task-row:focus-within .icon-btn { opacity: 1; }
.icon-btn:hover { color: var(--ink); background: var(--surface-2); }
.icon-btn svg { width: 16px; height: 16px; fill: currentColor; }
.icon-btn.danger:hover { color: var(--danger); background: #fbeeee; }
.star-btn.is-on { color: #d97706; opacity: 1; }
.star-btn.is-on svg path { fill: #d97706; }
.star-btn svg path { fill: none; stroke: currentColor; stroke-width: 1.6; }
.star-btn.is-on svg path { fill: currentColor; stroke: none; }

.priority-flag {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
  font-size: 12px; font-weight: 600; padding: 3px 7px; border-radius: 999px;
}
.priority-flag svg { width: 12px; height: 12px; fill: currentColor; }
.priority-flag.p-high { color: var(--danger); background: #fbeeee; }
.priority-flag.p-medium { color: var(--warn); background: #fdf3e3; }
.priority-flag.p-low { color: #6b7280; background: var(--surface-2); }
.priority-flag.priority-none { color: var(--ink-3); opacity: 0; }
.task-row:hover .priority-flag.priority-none, .task-row:focus-within .priority-flag.priority-none { opacity: 1; }

.completed-toggle {
  margin: 24px 4px 10px; padding: 2px 4px; font-size: 12px; font-weight: 650;
  letter-spacing: .07em; text-transform: uppercase; color: var(--ink-3);
}
.completed-toggle:hover { color: var(--ink); }

.empty-state { text-align: center; padding: 70px 20px; color: var(--ink-3); }
.empty-title { margin: 0 0 6px; font-size: 17px; font-weight: 600; color: var(--ink-2); }
.empty-copy { margin: 0; font-size: 14px; }

.composer {
  display: flex; gap: 8px; align-items: center;
  margin: 0 34px 26px; padding: 10px; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow);
}
.composer input { flex: 1; border: 0; outline: none; background: transparent; padding: 6px 8px; font-size: 15px; min-width: 0; }
.composer input::placeholder { color: var(--ink-3); }
.composer button {
  padding: 8px 16px; border-radius: 9px; background: var(--accent); color: #fff;
  font-weight: 600; font-size: 14px; transition: background .15s, transform .1s;
}
.composer button:hover { background: var(--accent-ink); }
.composer button:active { transform: scale(.97); }

/* ----------------------- signature completion ----------------------- */
.complete-btn {
  width: 28px; height: 28px; flex: none; border-radius: 50%;
  display: grid; place-items: center; position: relative; padding: 0;
}
.complete-svg { width: 24px; height: 24px; transform: rotate(0deg); }
.complete-svg circle { fill: none; stroke-width: 1.8; }
.complete-svg .ring-track { stroke: var(--line-strong); transition: stroke .2s; }
.complete-btn:hover .ring-track { stroke: var(--accent); }
.complete-svg .ring-fill { fill: var(--accent); stroke: none; opacity: 0; }
.complete-svg .ring-prog {
  stroke: var(--accent); stroke-linecap: round;
  stroke-dasharray: 56.55; stroke-dashoffset: 56.55; transform: rotate(-90deg); transform-origin: center;
}
.complete-svg .tick {
  fill: none; stroke: #fff; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round;
  stroke-dasharray: 15; stroke-dashoffset: 15;
}
/* settled completed state */
.task-row.is-done .complete-svg .ring-prog { stroke-dashoffset: 0; }
.task-row.is-done .complete-svg .ring-fill { opacity: 1; }
.task-row.is-done .complete-svg .tick { stroke-dashoffset: 0; }
.task-row.is-done .complete-svg .ring-track { stroke: var(--accent); }
/* the moment of completion: ring sweeps around, fill blooms, tick draws */
.task-row.just-done .complete-svg { animation: ringRotate .75s cubic-bezier(.22, 1, .36, 1) both; }
.task-row.just-done .complete-svg .ring-prog { animation: ringSweep .65s cubic-bezier(.22, 1, .36, 1) both; }
.task-row.just-done .complete-svg .ring-fill { animation: fillBloom .4s .3s ease both; }
.task-row.just-done .complete-svg .tick { animation: tickDraw .35s .48s cubic-bezier(.22, 1, .36, 1) both; }
.task-row.just-done .complete-btn::after {
  content: ""; position: absolute; inset: -2px; border-radius: 50%;
  border: 2px solid var(--accent); animation: pulseOut .65s ease-out both;
}
@keyframes ringRotate { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes ringSweep { from { stroke-dashoffset: 56.55; } to { stroke-dashoffset: 0; } }
@keyframes fillBloom { from { opacity: 0; } to { opacity: 1; } }
@keyframes tickDraw { from { stroke-dashoffset: 15; } to { stroke-dashoffset: 0; } }
@keyframes pulseOut { from { transform: scale(.8); opacity: .8; } to { transform: scale(1.55); opacity: 0; } }

/* -------------------------------- drawer -------------------------------- */
.drawer {
  position: fixed; top: 0; right: 0; height: 100dvh; width: min(380px, 100vw);
  background: var(--surface); border-left: 1px solid var(--line); box-shadow: var(--drawer-shadow);
  padding: 20px 22px 26px; overflow-y: auto; z-index: 40;
  transform: translateX(24px); opacity: 0; transition: transform .25s cubic-bezier(.22, 1, .36, 1), opacity .2s;
}
.drawer.is-open { transform: translateX(0); opacity: 1; }
.drawer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; font-size: 12px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3); }
.drawer-head button { font-size: 22px; line-height: 1; color: var(--ink-2); padding: 2px 8px; border-radius: 8px; }
.drawer-head button:hover { background: var(--surface-2); }
#drawer-title {
  width: 100%; font-size: 21px; font-weight: 650; letter-spacing: -.015em;
  border: 0; outline: none; padding: 2px 0 10px; background: transparent; resize: none;
}
.field-label, .field legend { display: block; font-size: 12px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase; color: var(--ink-3); margin: 18px 0 7px; }
.field { border: 0; padding: 0; margin: 0; }
#drawer-notes, #drawer-list, #drawer-due, #list-name-input, #subtask-input {
  width: 100%; padding: 9px 11px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); font-size: 14px;
}
#drawer-notes { resize: vertical; min-height: 84px; }
.due-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.due-row input { flex: 1; min-width: 140px; }
.due-row button {
  padding: 8px 12px; border: 1px solid var(--line); border-radius: 999px; font-size: 13px; font-weight: 550; color: var(--ink-2);
}
.due-row button:hover { border-color: var(--accent); color: var(--accent-ink); }
.priority-row { display: flex; gap: 6px; flex-wrap: wrap; }
.priority-row button {
  padding: 8px 13px; border: 1px solid var(--line); border-radius: 999px; font-size: 13px; font-weight: 550; color: var(--ink-2);
}
.priority-row button.is-active { background: var(--ink); border-color: var(--ink); color: #fff; }
.field-row { display: flex; gap: 14px; align-items: flex-end; }
.field-row .field { flex: 1; }
.important-toggle {
  display: inline-flex; align-items: center; gap: 7px; padding: 9px 13px; margin-bottom: 1px;
  border: 1px solid var(--line); border-radius: 999px; font-size: 13.5px; font-weight: 550; color: var(--ink-2);
}
.important-toggle svg { width: 16px; height: 16px; }
.important-toggle svg path { fill: none; stroke: currentColor; stroke-width: 1.6; }
.important-toggle.is-on { color: #92400e; border-color: #f2d5a7; background: #fdf6ea; }
.important-toggle.is-on svg path { fill: #d97706; stroke: none; }
.subtask-progress { text-transform: none; letter-spacing: 0; font-weight: 500; color: var(--ink-3); }
.subtask-list { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.subtask-row { display: flex; align-items: center; gap: 9px; padding: 6px 4px; border-radius: 9px; }
.subtask-row:hover { background: var(--surface-2); }
.sub-check {
  width: 21px; height: 21px; flex: none; border-radius: 50%; border: 1.8px solid var(--line-strong);
  display: grid; place-items: center; color: #fff; transition: background .15s, border-color .15s;
}
.sub-check svg { width: 12px; height: 12px; opacity: 0; }
.sub-check:hover { border-color: var(--accent); }
.subtask-row.is-done .sub-check { background: var(--accent); border-color: var(--accent); }
.subtask-row.is-done .sub-check svg { opacity: 1; }
.subtask-row.is-done .sub-title { color: var(--ink-3); text-decoration: line-through; }
.sub-title { flex: 1; font-size: 14.5px; }
.icon-btn.small { width: 26px; height: 26px; opacity: 0; }
.subtask-row:hover .icon-btn.small { opacity: 1; }
.subtask-add { display: flex; gap: 6px; }
.subtask-add input { flex: 1; }
.subtask-add button { padding: 8px 13px; border-radius: 9px; border: 1px solid var(--line-strong); font-weight: 550; font-size: 13.5px; }
.subtask-add button:hover { border-color: var(--accent); color: var(--accent-ink); }
.drawer-foot {
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  margin-top: 30px; padding-top: 16px; border-top: 1px solid var(--line);
}
.created-line { font-size: 12.5px; color: var(--ink-3); }
.danger-text { color: var(--danger); font-weight: 600; font-size: 14px; padding: 6px 8px; border-radius: 8px; }
.danger-text:hover { background: #fbeeee; }

/* --------------------------------- modal --------------------------------- */
.modal-backdrop {
  position: fixed; inset: 0; z-index: 50; display: grid; place-items: center;
  background: rgba(24, 24, 28, .38); backdrop-filter: blur(2px); padding: 18px;
}
.modal-backdrop[hidden] { display: none; }
.modal-panel {
  width: min(420px, 100%); background: var(--surface); border-radius: 16px;
  box-shadow: 0 24px 70px rgba(20, 20, 30, .28); padding: 24px 26px 22px;
  animation: modalIn .2s cubic-bezier(.22, 1, .36, 1) both;
}
@keyframes modalIn { from { transform: translateY(8px) scale(.985); opacity: 0; } }
.modal-panel h2 { margin: 0 0 14px; font-size: 19px; letter-spacing: -.02em; }
.modal-copy { color: var(--ink-2); font-size: 14px; margin: 0 0 6px; }
.color-row { display: flex; gap: 9px; margin-top: 4px; }
.color-row button {
  width: 26px; height: 26px; border-radius: 50%; background: var(--dot);
  border: 2px solid transparent; box-shadow: inset 0 0 0 2px var(--surface);
  transition: transform .12s;
}
.color-row button:hover { transform: scale(1.12); }
.color-row button.is-active { border-color: var(--ink); }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 24px; }
.btn-primary { padding: 9px 16px; border-radius: 9px; background: var(--accent); color: #fff; font-weight: 600; font-size: 14px; }
.btn-primary:hover { background: var(--accent-ink); }
.btn-ghost { padding: 9px 14px; border-radius: 9px; border: 1px solid var(--line-strong); font-weight: 550; font-size: 14px; color: var(--ink-2); }
.btn-ghost:hover { color: var(--ink); }
.btn-danger { padding: 9px 16px; border-radius: 9px; background: var(--danger); color: #fff; font-weight: 600; font-size: 14px; }
.btn-danger:disabled { opacity: .45; cursor: not-allowed; }
.shortcut-list { margin: 0; display: flex; flex-direction: column; gap: 10px; font-size: 14px; }
.shortcut-list > div { display: flex; gap: 14px; align-items: baseline; }
.shortcut-list dt { min-width: 118px; text-align: right; }
.shortcut-list dd { margin: 0; color: var(--ink-2); }

/* --------------------------------- toast --------------------------------- */
.toast {
  position: fixed; left: 50%; bottom: 22px; transform: translate(-50%, 12px); z-index: 60;
  display: flex; align-items: center; gap: 12px; max-width: min(480px, calc(100vw - 32px));
  background: #232529; color: #f4f4f2; border-radius: 12px; padding: 11px 14px 11px 18px;
  box-shadow: 0 16px 44px rgba(20, 20, 30, .35); font-size: 14px;
  opacity: 0; pointer-events: none; transition: opacity .22s, transform .22s cubic-bezier(.22, 1, .36, 1);
}
.toast.is-visible { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.toast[hidden] { display: none; }
#toast-message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#toast-action { color: #b9c2ff; font-weight: 650; padding: 4px 6px; border-radius: 6px; }
#toast-action:hover { color: #d6dbff; }
#toast-dismiss { color: #a7abb3; font-size: 18px; line-height: 1; padding: 2px 6px; }

/* ------------------------------- responsive ------------------------------- */
@media (max-width: 820px) {
  .app { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
  .sidebar {
    flex-direction: row; align-items: center; gap: 12px; overflow-x: auto; overflow-y: hidden;
    padding: 10px 14px; border-right: 0; border-bottom: 1px solid var(--line);
  }
  .brand { flex: none; }
  .nav-group { flex-direction: row; gap: 4px; }
  .nav-item { width: auto; white-space: nowrap; }
  .sidebar-section { display: flex; align-items: center; gap: 6px; }
  .sidebar-section-head { padding: 0; }
  .list-nav { flex-direction: row; }
  .progress-card, .sidebar-foot { display: none; }
  .main-head { padding: 18px 16px 10px; }
  .main-head h1 { font-size: 24px; }
  .search-box input { width: 140px; }
  .task-container { padding: 4px 14px 14px; }
  .composer { margin: 0 14px 16px; }
  .icon-btn { opacity: 1; }
  .drag-handle { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
}
`;

const TODO_README = `# Tasks — Kavora To-Do app template

A premium to-do list built as a real Studio project. Open the interactive
preview (Scripts on) to use it; tasks persist across refreshes.

- **Views** — Today, Upcoming, All Tasks, Completed, Important, plus your own lists
- **Tasks** — due dates, priorities, notes, subtasks, important flag
- **Completion** — click the circle: the ring sweeps around, the tick draws in
- **Ordering** — drag the handle, or focus a task and press Alt+↑ / Alt+↓
- **Keyboard** — \`n\` new task · \`/\` search · \`1\`–\`5\` views · \`Space\` complete · \`?\` all shortcuts

Files: \`index.html\` (structure), \`styles.css\` (design system + animation),
\`script.js\` (state, rendering, storage). Ask the AI assistant to restyle or
extend any of them — every button here is wired to real state.
`;

function file(path: string, content: string): StudioFile {
  const language = languageForPath(path);
  if (!language) throw new Error(`Unsupported template file: ${path}`);
  return { path, content, language };
}

export function createTodoProject(name: string, id: string, now: string): WebsiteProject {
  const safeName = name.trim().slice(0, 120) || 'Tasks';
  return {
    id,
    name: safeName,
    kind: 'todo',
    createdAt: now,
    updatedAt: now,
    files: [
      file('index.html', TODO_INDEX_HTML),
      file('styles.css', TODO_STYLES_CSS),
      file('script.js', TODO_SCRIPT_JS),
      file('README.md', TODO_README),
    ],
  };
}
