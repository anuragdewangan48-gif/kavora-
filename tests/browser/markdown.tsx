import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/newsreader';
import '@/app/globals.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MessageTurn } from '@/components/chat/MessageTurn';
import { markdownFixtures } from '../fixtures/response-markdown';

type Fixture = keyof typeof markdownFixtures;

declare global {
  interface Window {
    showMarkdownFixture: (
      name: Fixture,
      state?: 'fresh' | 'stream' | 'finish',
      length?: number,
    ) => void;
  }
}

const root = createRoot(document.getElementById('root')!);
const noop = () => {};
let revision = 0;
window.showMarkdownFixture = (name, state = 'fresh', length) => {
  if (state === 'fresh') revision++;
  flushSync(() =>
    root.render(
      <div className="kv-shell">
        <main className="message-list kv-msg-list" aria-label="Conversation fixture">
          <MessageTurn
            key={`${name}-${revision}`}
            busy={state === 'stream'}
            onRevise={noop}
            onBranch={noop}
            message={{
              id: 'a1',
              role: 'assistant',
              status: state === 'stream' ? 'streaming' : 'complete',
              content: markdownFixtures[name].slice(0, length),
            }}
          />
        </main>
      </div>,
    ),
  );
};
