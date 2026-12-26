'use client';

import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { toast } from 'sonner';
import { useWorkspace, type WorkspaceError } from '@/hooks/use-workspace';

type WorkspaceEngine = ReturnType<typeof useWorkspace>;

const WorkspaceContext = createContext<WorkspaceEngine | null>(null);

/**
 * Owns the workspace engine above the route segment so chat history, selection,
 * persistence, and any in-flight generation survive navigation between Chat
 * and Plugins.
 */
type WorkspaceProviderProps = {
  children: ReactNode;
  /** Allows isolated tests to exercise the same database hydration as the browser. */
  sync?: boolean;
  temporary?: boolean;
};

function WorkspaceProviderInner({ children, sync, temporary = false }: WorkspaceProviderProps) {
  const handleError = useCallback((error: WorkspaceError) => {
    toast.error(error.message);
  }, []);
  const workspace = useWorkspace({ temporary, onError: handleError, ...(sync === undefined ? {} : { sync }) });

  return <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>;
}

export function WorkspaceProvider(props: WorkspaceProviderProps) {
  const pathname = usePathname();
  // Studio is a standalone editor, not a chat workspace. Avoid mounting the
  // chat history engine (and its backend requests) on editor/shared routes.
  if (pathname === '/studio' || pathname?.startsWith('/studio/')) return <>{props.children}</>;
  return <WorkspaceProviderInner {...props} />;
}

export function useWorkspaceContext(): WorkspaceEngine {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) {
    throw new Error('useWorkspaceContext must be used inside a WorkspaceProvider.');
  }
  return workspace;
}

/**
 * Route components remain usable on their own (including isolated tests),
 * while the app-level provider is the single owner during real navigation.
 */
export function WorkspaceProviderBoundary({ children }: { children: ReactNode }) {
  const workspace = useContext(WorkspaceContext);
  return workspace ? <>{children}</> : <WorkspaceProvider>{children}</WorkspaceProvider>;
}
