import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StarterPrompts, STARTER_PROMPTS } from '@/components/chat/StarterPrompts';

describe('authored starter prompts', () => {
  it('offers four distinct, fully authored workflow categories', () => {
    expect(STARTER_PROMPTS).toHaveLength(4);
    expect(new Set(STARTER_PROMPTS.map((starter) => starter.title)).size).toBe(4);
    const allPrompts = STARTER_PROMPTS.flatMap((starter) =>
      starter.choices.map((choice) => choice.prompt),
    );
    expect(new Set(allPrompts).size).toBe(allPrompts.length);
    for (const starter of STARTER_PROMPTS) {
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
    // Research runs deep; every other category runs extended thinking.
    const deep = STARTER_PROMPTS.filter((starter) => starter.deepResearch);
    expect(deep).toHaveLength(1);
    expect(deep[0].title).toBe('Compare sources');
    for (const starter of STARTER_PROMPTS) {
      if (!starter.deepResearch) expect(starter.extended).toBe(true);
    }
  });

  it('asks which prompt to run instead of injecting on chip click', async () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} />);
    const starter = STARTER_PROMPTS[0];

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

  it('offers every category through the same choose step', async () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} />);

    for (const [index, starter] of STARTER_PROMPTS.entries()) {
      fireEvent.click(screen.getByRole('button', { name: starter.title }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: starter.choices[0].label }));
      expect(onSelect).toHaveBeenCalledTimes(index + 1);
      expect(onSelect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: starter.title,
          prompt: starter.choices[0].prompt,
          ...(starter.deepResearch ? { deepResearch: true } : { extended: true }),
        }),
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
  });

  it('returns focus to the chip when dismissed without a pick', async () => {
    render(<StarterPrompts onSelect={vi.fn()} />);
    const chip = screen.getByRole('button', { name: STARTER_PROMPTS[0].title });
    chip.focus();
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // FocusScope restores focus in a setTimeout after unmount.
    await waitFor(() => expect(chip).toHaveFocus());
  });

  it('does not steal focus back to the chip after a pick', async () => {
    render(<StarterPrompts onSelect={vi.fn()} />);
    const chip = screen.getByRole('button', { name: STARTER_PROMPTS[0].title });
    chip.focus();
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: STARTER_PROMPTS[0].choices[0].label }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Past the FocusScope restore window: focus must stay where the composer
    // draft-injection effect put it, never bounce back to the chip.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(chip).not.toHaveFocus();
  });

  it('disables every chip and blocks the flow while busy', () => {
    const onSelect = vi.fn();
    render(<StarterPrompts onSelect={onSelect} disabled />);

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
