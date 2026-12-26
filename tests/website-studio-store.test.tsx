import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STUDIO_STORAGE_KEY } from '@/features/website-studio/model';
import { useWebsiteStudio } from '@/features/website-studio/use-website-studio';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('website studio store', () => {
  it('commits code changes through one project state and supports undo and redo', async () => {
    const { result } = renderHook(() => useWebsiteStudio());
    await waitFor(() => expect(result.current.ready).toBe(true));
    const original = result.current.project.files.find((file) => file.path === 'index.html')!.content;
    act(() => {
      expect(result.current.updateFile('index.html', original.replace('Spaces with', 'Made with'))).toBe(true);
    });
    expect(result.current.project.files.find((file) => file.path === 'index.html')!.content).toContain('Made with');
    expect(result.current.canUndo).toBe(true);
    expect(result.current.versions[0]?.label).toBe('Code update');
    act(() => result.current.undo());
    expect(result.current.project.files.find((file) => file.path === 'index.html')!.content).toBe(original);
    expect(result.current.canRedo).toBe(true);
    act(() => result.current.redo());
    expect(result.current.project.files.find((file) => file.path === 'index.html')!.content).toContain('Made with');
  });

  it('persists the active library and restores a saved version', async () => {
    const { result } = renderHook(() => useWebsiteStudio());
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => result.current.renameProject('A quieter website'));
    await waitFor(() => expect(result.current.saveStatus).toBe('saved'));
    const stored = JSON.parse(localStorage.getItem(STUDIO_STORAGE_KEY)!) as { projects: Array<{ name: string }> };
    expect(stored.projects[0]?.name).toBe('A quieter website');
    const initial = result.current.versions.find((version) => version.label === 'Initial project');
    expect(initial).toBeDefined();
    act(() => {
      expect(result.current.restoreVersion(initial!.id)).toBe(true);
    });
    expect(result.current.project.name).toBe('North & Form');
    expect(result.current.versions[0]?.label).toContain('Restored');
  });

  it('creates and switches real projects without sharing their history', async () => {
    const { result } = renderHook(() => useWebsiteStudio());
    await waitFor(() => expect(result.current.ready).toBe(true));
    let id = '';
    act(() => {
      id = result.current.createProject('Second site') ?? '';
    });
    expect(id).toBeTruthy();
    expect(result.current.project.name).toBe('Second site');
    expect(result.current.project.id).toBe(id);
    expect(result.current.canUndo).toBe(false);
    act(() => result.current.switchProject('project-north-form'));
    expect(result.current.project.name).toBe('North & Form');
  });
});
