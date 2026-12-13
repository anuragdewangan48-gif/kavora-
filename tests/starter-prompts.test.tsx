import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StarterPrompts,
  STARTER_PROMPTS,
  TEXT_STARTER_PROMPTS,
} from '@/components/chat/StarterPrompts';
import {
  loadPluginConnections,
  PluginApiError,
  type PluginConnection,
  type PluginConnectionsSnapshot,
} from '@/features/plugins/ui/api';
import { analyzeIntent } from '@/server/plugins/routing/intent';

vi.mock('@/features/plugins/ui/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/plugins/ui/api')>()),
  loadPluginConnections: vi.fn(),
}));

describe('authored starter prompts', () => {
  it('offers four distinct, fully authored workflow categories', () => {
    expect(STARTER_PROMPTS.map((starter) => starter.title)).toEqual([
      'Understand a topic',
      'Draft a message',
      'Plan next steps',
      'Suggest improvements in my repo',
    ]);
    const allPrompts = TEXT_STARTER_PROMPTS.flatMap((starter) =>
      starter.choices.map((choice) => choice.prompt),
    );
    expect(new Set(allPrompts).size).toBe(allPrompts.length);
    for (const starter of TEXT_STARTER_PROMPTS) {
      expect(starter.title.length).toBeGreaterThan(12);
      expect(starter.description.length).toBeGreaterThan(30);
      expect(starter.choices.length).toBeGreaterThanOrEqual(3);
      // The category's default prompt is its first choice — one authored string,
      // never a drifted copy.
      expect(starter.choices[0].prompt).toBe(starter.prompt);
      for (const choice of starter.choices) {
        expect(choice.label.length).toBeGreaterThan(20);
        expect(choice.prompt.length).toBeGreaterThan(100);
      }
    }
  });

  it('asks which prompt to run instead of injecting on chip click', async () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} onGitHubSend={() => false} />);
    const starter = TEXT_STARTER_PROMPTS[0];

    const chip = screen.getByRole('button', { name: starter.title });
    expect(chip).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(chip);

    const dialog = await screen.findByRole('dialog');
    expect(onSelect).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('heading', { name: starter.title })).toBeInTheDocument();
    for (const choice of starter.choices) {
      expect(within(dialog).getByRole('button', { name: choice.label })).toBeInTheDocument();
    }

    // Picking a choice launches exactly that prompt, with the category's mode.
    const choice = starter.choices[1];
    fireEvent.click(within(dialog).getByRole('button', { name: choice.label }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        title: starter.title,
        prompt: choice.prompt,
        extended: true,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('offers every text category through the same choose step', async () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} onGitHubSend={() => false} />);

    for (const [index, starter] of TEXT_STARTER_PROMPTS.entries()) {
      fireEvent.click(screen.getByRole('button', { name: starter.title }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: starter.choices[0].label }));
      expect(onSelect).toHaveBeenCalledTimes(index + 1);
      expect(onSelect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: starter.title,
          prompt: starter.choices[0].prompt,
          extended: true,
        }),
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
  });

  it('returns focus to the chip when dismissed without a pick', async () => {
    render(<StarterPrompts onSelect={vi.fn()} onGitHubSend={() => false} />);
    const chip = screen.getByRole('button', { name: TEXT_STARTER_PROMPTS[0].title });
    chip.focus();
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // FocusScope restores focus in a setTimeout after unmount.
    await waitFor(() => expect(chip).toHaveFocus());
  });

  it('does not steal focus back to the chip after a pick', async () => {
    render(<StarterPrompts onSelect={vi.fn()} onGitHubSend={() => false} />);
    const chip = screen.getByRole('button', { name: TEXT_STARTER_PROMPTS[0].title });
    chip.focus();
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: TEXT_STARTER_PROMPTS[0].choices[0].label }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Past the FocusScope restore window: focus must stay where the composer
    // draft-injection effect put it, never bounce back to the chip.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(chip).not.toHaveFocus();
  });

  it('disables every chip and blocks the flow while busy', () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} onGitHubSend={() => false} disabled />);

    const chips = screen.getAllByRole('button');
    expect(chips).toHaveLength(STARTER_PROMPTS.length);
    for (const chip of chips) {
      expect(chip).toBeDisabled();
      fireEvent.click(chip);
    }
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

const githubTitle = 'Suggest improvements in my repo';
const github: PluginConnection = {
  id: 'github-connection',
  provider: 'github',
  status: 'connected',
  account: { id: 'octo', label: 'octo', email: null, metadata: {} },
  scopes: ['repo'],
  expiresAt: null,
  canRefresh: false,
  requiresReauth: false,
  lastErrorCode: null,
  connectedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const snapshot = (...connections: PluginConnection[]): PluginConnectionsSnapshot => ({
  ok: true,
  action: 'plugin.connections.list',
  readiness: {
    authConfigured: true,
    persistenceConfigured: true,
    encryptionConfigured: true,
    serverProvidersEnabled: true,
  },
  providers: [],
  connections,
});
const load = vi.mocked(loadPluginConnections);

async function openGitHub(onGitHubSend = vi.fn<(prompt: string) => boolean>(() => true)) {
  render(<StarterPrompts onSelect={vi.fn()} onGitHubSend={onGitHubSend} />);
  fireEvent.click(screen.getByRole('button', { name: githubTitle }));
  return { dialog: within(await screen.findByRole('dialog')), onGitHubSend };
}

describe('GitHub starter', () => {
  beforeEach(() => {
    load.mockReset();
  });

  it('waits for the connection check and only sends the explicitly selected repo', async () => {
    let finishListing: ((value: PluginConnectionsSnapshot) => void) | undefined;
    load
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishListing = resolve;
          }),
      )
      .mockResolvedValueOnce(snapshot(github));
    const { dialog, onGitHubSend } = await openGitHub();
    expect(dialog.getByRole('status')).toHaveTextContent('Checking GitHub connection');
    expect(dialog.queryByRole('link', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
    await act(async () => finishListing?.(snapshot(github)));

    const input = await dialog.findByRole('textbox', { name: 'GitHub repository' });
    const submit = dialog.getByRole('button', { name: 'Get suggestions' });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: 'ambiguous-repo' } });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: '  octo/roadmap  ' } });
    expect(onGitHubSend).not.toHaveBeenCalled();
    fireEvent.click(submit);

    await waitFor(() => expect(onGitHubSend).toHaveBeenCalledTimes(1));
    expect(load).toHaveBeenCalledTimes(2);
    const prompt = onGitHubSend.mock.calls[0]?.[0];
    expect(prompt).toContain('octo/roadmap');
    expect(prompt).toContain('read-only');
    expect(analyzeIntent(prompt ?? '').wantsMutation).toBe(false);
  });

  it('routes a disconnected GitHub account to Plugins without sending a message', async () => {
    load.mockResolvedValue(snapshot({ ...github, provider: 'linear' }));
    const { dialog, onGitHubSend } = await openGitHub();
    expect(await dialog.findByRole('link', { name: 'Connect GitHub' })).toHaveAttribute(
      'href',
      '/plugins',
    );
    expect(dialog.queryByRole('button', { name: 'Get suggestions' })).not.toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it.each(['expired', 'revoked', 'needs_reauth', 'error'] as const)(
    'does not send when the GitHub connection is %s',
    async (status) => {
      load.mockResolvedValue(snapshot({ ...github, status }));
      const { dialog, onGitHubSend } = await openGitHub();
      expect(await dialog.findByRole('link', { name: /GitHub in Plugins/ })).toHaveAttribute(
        'href',
        '/plugins',
      );
      expect(onGitHubSend).not.toHaveBeenCalled();
    },
  );

  it('requires sign-in when the connection API returns a 401', async () => {
    load.mockRejectedValue(new PluginApiError('Unauthorized', { status: 401 }));
    const { dialog, onGitHubSend } = await openGitHub();
    expect(await dialog.findByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      '/sign-in?next=%2Fplugins',
    );
    expect(dialog.queryByRole('link', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it('reports forbidden accounts without offering to connect or send', async () => {
    load.mockRejectedValue(new PluginApiError('Forbidden', { status: 403 }));
    const { dialog, onGitHubSend } = await openGitHub();
    expect(
      await dialog.findByText('This account cannot access GitHub plugins.'),
    ).toBeInTheDocument();
    expect(dialog.queryByRole('link', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it('distinguishes a failed check from disconnection and allows retry', async () => {
    load.mockRejectedValueOnce(new Error('Network failure')).mockResolvedValueOnce(snapshot(github));
    const { dialog, onGitHubSend } = await openGitHub();
    const retry = await dialog.findByRole('button', { name: 'Try again' });
    expect(dialog.queryByRole('link', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    fireEvent.click(retry);
    expect(await dialog.findByRole('textbox', { name: 'GitHub repository' })).toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it('does not offer to send when server plugins are disabled', async () => {
    const connected = snapshot(github);
    load.mockResolvedValue({
      ...connected,
      readiness: { ...connected.readiness, serverProvidersEnabled: false },
    });
    const { dialog, onGitHubSend } = await openGitHub();
    expect(
      await dialog.findByText('GitHub plugins are unavailable in this workspace.'),
    ).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Get suggestions' })).not.toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it('rechecks the connection at submit and never sends after disconnection', async () => {
    load.mockResolvedValueOnce(snapshot(github)).mockResolvedValueOnce(snapshot());
    const { dialog, onGitHubSend } = await openGitHub();
    fireEvent.change(await dialog.findByRole('textbox', { name: 'GitHub repository' }), {
      target: { value: 'octo/roadmap' },
    });
    fireEvent.click(dialog.getByRole('button', { name: 'Get suggestions' }));
    expect(await dialog.findByRole('link', { name: 'Connect GitHub' })).toBeInTheDocument();
    expect(onGitHubSend).not.toHaveBeenCalled();
  });

  it('cancels an in-flight check when the dialog closes', async () => {
    load.mockImplementation(() => new Promise(() => {}));
    const { dialog, onGitHubSend } = await openGitHub();
    const signal = load.mock.calls[0]?.[0];
    fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(signal?.aborted).toBe(true));
    expect(onGitHubSend).not.toHaveBeenCalled();
  });
});
