'use client';

import { useCallback, useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react';
import { createBlankProject } from './fixtures';
import { createDevProject } from './dev-template';
import { createTodoProject } from './todo-template';
import {
  applyStudioStyles,
  createDefaultLibrary,
  createStudioVersion,
  deleteStudioProjectFile,
  MAX_STUDIO_PROJECTS,
  MAX_STUDIO_VERSIONS,
  parseStudioLibrary,
  renameStudioProjectFile,
  STUDIO_STORAGE_KEY,
  touchStudioProject,
  updateStudioElementText,
  updateStudioProjectFile,
  addStudioProjectFile,
} from './model';
import type { StudioLibrary, StudioStyleValues, StudioVersion, WebsiteProject } from './types';

export type StudioSaveStatus = 'saved' | 'saving' | 'error';

/** Templates offered by the New Project dialog. */
export type StudioProjectTemplate = 'blank' | 'todo' | 'dev';

interface EditorState {
  library: StudioLibrary;
  past: Record<string, WebsiteProject[]>;
  future: Record<string, WebsiteProject[]>;
  lastCommit: Record<string, { key: string; versionId: string; at: number }>;
  ready: boolean;
}

type EditorAction =
  | { type: 'hydrate'; library: StudioLibrary }
  | {
      type: 'commit';
      project: WebsiteProject;
      label: string;
      now: string;
      versionId: string;
      coalesceKey?: string;
    }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'switch'; projectId: string }
  | { type: 'create'; library: StudioLibrary; projectId: string }
  | {
      type: 'restore';
      project: WebsiteProject;
      label: string;
      now: string;
      versionId: string;
      coalesceKey?: never;
    };

function activeProject(state: EditorState): WebsiteProject {
  return (
    state.library.projects.find((project) => project.id === state.library.activeProjectId) ??
    state.library.projects[0]!
  );
}

function initialState(): EditorState {
  return { library: createDefaultLibrary(), past: {}, future: {}, lastCommit: {}, ready: false };
}

const subscribeToClient = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

function replaceProject(state: EditorState, project: WebsiteProject): StudioLibrary {
  return {
    ...state.library,
    projects: state.library.projects.map((entry) => (entry.id === project.id ? project : entry)),
  };
}

function commit(
  state: EditorState,
  action: Extract<EditorAction, { type: 'commit' | 'restore' }>,
): EditorState {
  const current = activeProject(state);
  if (
    current.id !== action.project.id ||
    JSON.stringify(current) === JSON.stringify(action.project)
  )
    return state;
  const projectId = current.id;
  const at = Date.parse(action.now) || Date.now();
  const previousCommit = state.lastCommit[projectId];
  const coalesce =
    action.coalesceKey &&
    previousCommit?.key === action.coalesceKey &&
    at - previousCommit.at < 900 &&
    (state.library.versions[projectId] ?? []).some(
      (version) => version.id === previousCommit.versionId,
    );
  if (coalesce && previousCommit) {
    const versions = (state.library.versions[projectId] ?? []).map((version) =>
      version.id === previousCommit.versionId ? { ...version, project: action.project } : version,
    );
    return {
      ...state,
      library: {
        ...replaceProject(state, action.project),
        versions: { ...state.library.versions, [projectId]: versions },
      },
      lastCommit: { ...state.lastCommit, [projectId]: { ...previousCommit, at } },
      future: { ...state.future, [projectId]: [] },
    };
  }
  const version = createStudioVersion(action.project, action.label, action.versionId, action.now);
  const versions = [version, ...(state.library.versions[projectId] ?? [])].slice(
    0,
    MAX_STUDIO_VERSIONS,
  );
  const lastCommit = { ...state.lastCommit };
  if (action.coalesceKey)
    lastCommit[projectId] = { key: action.coalesceKey, versionId: action.versionId, at };
  else delete lastCommit[projectId];
  return {
    ...state,
    library: {
      ...replaceProject(state, action.project),
      versions: { ...state.library.versions, [projectId]: versions },
    },
    past: { ...state.past, [projectId]: [...(state.past[projectId] ?? []), current].slice(-30) },
    future: { ...state.future, [projectId]: [] },
    lastCommit,
  };
}

function reducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'hydrate':
      return { library: action.library, past: {}, future: {}, lastCommit: {}, ready: true };
    case 'commit':
    case 'restore':
      return commit(state, action);
    case 'undo': {
      const project = activeProject(state);
      const past = state.past[project.id] ?? [];
      const previous = past.at(-1);
      if (!previous) return state;
      return {
        ...state,
        library: replaceProject(state, previous),
        past: { ...state.past, [project.id]: past.slice(0, -1) },
        future: {
          ...state.future,
          [project.id]: [project, ...(state.future[project.id] ?? [])].slice(0, 30),
        },
        lastCommit: {},
      };
    }
    case 'redo': {
      const project = activeProject(state);
      const future = state.future[project.id] ?? [];
      const next = future[0];
      if (!next) return state;
      return {
        ...state,
        library: replaceProject(state, next),
        past: {
          ...state.past,
          [project.id]: [...(state.past[project.id] ?? []), project].slice(-30),
        },
        future: { ...state.future, [project.id]: future.slice(1) },
        lastCommit: {},
      };
    }
    case 'switch':
      if (!state.library.projects.some((project) => project.id === action.projectId)) return state;
      return {
        ...state,
        library: { ...state.library, activeProjectId: action.projectId },
        lastCommit: {},
      };
    case 'create':
      return {
        library: action.library,
        past: { ...state.past, [action.projectId]: [] },
        future: { ...state.future, [action.projectId]: [] },
        lastCommit: {},
        ready: state.ready,
      };
  }
}

let idCounter = 0;
function makeId(prefix: string): string {
  idCounter += 1;
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${idCounter}`;
  return `${prefix}-${random}`;
}

export function useWebsiteStudio() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const clientReady = useSyncExternalStore(subscribeToClient, getClientSnapshot, getServerSnapshot);
  const [saveStatus, setSaveStatus] = useState<StudioSaveStatus>('saved');
  const project = activeProject(state);
  const versions = useMemo(
    () => state.library.versions[project.id] ?? [],
    [state.library.versions, project.id],
  );

  useEffect(() => {
    if (!clientReady) return;
    let library = createDefaultLibrary();
    try {
      const stored = window.localStorage.getItem(STUDIO_STORAGE_KEY);
      if (stored) library = parseStudioLibrary(stored) ?? library;
    } catch {
      // A blocked or malformed local store falls back to the deterministic project.
    }
    dispatch({ type: 'hydrate', library });
  }, [clientReady]);

  useEffect(() => {
    if (!state.ready) return;
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(STUDIO_STORAGE_KEY, JSON.stringify(state.library));
        setSaveStatus('saved');
      } catch {
        setSaveStatus('error');
      }
    }, 320);
    return () => window.clearTimeout(timer);
  }, [state.library, state.ready]);

  const markSaving = useCallback(() => setSaveStatus('saving'), []);
  const commitProject = useCallback(
    (next: WebsiteProject, label: string, coalesceKey?: string) => {
      const now = new Date().toISOString();
      markSaving();
      dispatch({
        type: 'commit',
        project: next,
        label,
        now,
        versionId: makeId('version'),
        coalesceKey,
      });
    },
    [markSaving],
  );

  const undo = useCallback(() => {
    markSaving();
    dispatch({ type: 'undo' });
  }, [markSaving]);
  const redo = useCallback(() => {
    markSaving();
    dispatch({ type: 'redo' });
  }, [markSaving]);
  const switchProject = useCallback(
    (projectId: string) => {
      markSaving();
      dispatch({ type: 'switch', projectId });
    },
    [markSaving],
  );

  const createProject = useCallback(
    (name: string, template: StudioProjectTemplate = 'blank'): string | null => {
      if (state.library.projects.length >= MAX_STUDIO_PROJECTS || !name.trim()) return null;
      const id = makeId('project');
      const now = new Date().toISOString();
      const blank =
        template === 'todo'
          ? createTodoProject(name, id, now)
          : template === 'dev'
            ? createDevProject(name, id, now)
            : createBlankProject(name, id, now);
      const library: StudioLibrary = {
        ...state.library,
        activeProjectId: id,
        projects: [...state.library.projects, blank].slice(0, MAX_STUDIO_PROJECTS),
        versions: {
          ...state.library.versions,
          [id]: [createStudioVersion(blank, 'Initial project', makeId('version'), now)],
        },
      };
      markSaving();
      dispatch({ type: 'create', library, projectId: id });
      return id;
    },
    [markSaving, state.library],
  );

  const renameProject = useCallback(
    (name: string) => {
      if (!name.trim()) return;
      const renamed = {
        ...touchStudioProject(project, project.files),
        name: name.trim().slice(0, 120),
      };
      commitProject(renamed, 'Rename project');
    },
    [commitProject, project],
  );

  const updateFile = useCallback(
    (path: string, content: string) => {
      const next = updateStudioProjectFile(project, path, content);
      if (next === project) return false;
      commitProject(next, 'Code update', 'code');
      return true;
    },
    [commitProject, project],
  );

  const addFile = useCallback(
    (path: string, content = '') => {
      const next = addStudioProjectFile(project, path, content);
      if (!next) return false;
      commitProject(next, 'New file');
      return true;
    },
    [commitProject, project],
  );

  const renameFile = useCallback(
    (path: string, nextPath: string) => {
      const next = renameStudioProjectFile(project, path, nextPath);
      if (!next) return false;
      commitProject(next, 'Rename file');
      return true;
    },
    [commitProject, project],
  );

  const deleteFile = useCallback(
    (path: string) => {
      const next = deleteStudioProjectFile(project, path);
      if (!next) return false;
      commitProject(next, 'Delete file');
      return true;
    },
    [commitProject, project],
  );

  const updateText = useCallback(
    (id: string, text: string) => {
      const next = updateStudioElementText(project, id, text);
      if (next === project) return false;
      commitProject(next, 'Text edit');
      return true;
    },
    [commitProject, project],
  );

  const updateStyles = useCallback(
    (id: string, styles: Partial<StudioStyleValues>) => {
      const next = applyStudioStyles(project, id, styles);
      if (next === project) return false;
      commitProject(next, 'Visual edit');
      return true;
    },
    [commitProject, project],
  );

  const restoreVersion = useCallback(
    (versionId: string) => {
      const version: StudioVersion | undefined = versions.find((entry) => entry.id === versionId);
      if (!version) return false;
      const now = new Date().toISOString();
      markSaving();
      dispatch({
        type: 'restore',
        project: version.project,
        label: `Restored · ${version.label}`,
        now,
        versionId: makeId('version'),
      });
      return true;
    },
    [markSaving, versions],
  );

  return {
    library: state.library,
    project,
    versions,
    ready: state.ready,
    saveStatus,
    canUndo: Boolean(state.past[project.id]?.length),
    canRedo: Boolean(state.future[project.id]?.length),
    undo,
    redo,
    switchProject,
    createProject,
    renameProject,
    commitProject,
    updateFile,
    addFile,
    renameFile,
    deleteFile,
    updateText,
    updateStyles,
    restoreVersion,
  };
}

export type WebsiteStudioStore = ReturnType<typeof useWebsiteStudio>;
