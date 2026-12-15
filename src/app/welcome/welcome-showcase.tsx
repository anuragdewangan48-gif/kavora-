'use client';

import Link from 'next/link';
import { useState } from 'react';
import styles from './welcome.module.css';

const examples = [
  { name: 'Research', question: 'What should I compare before choosing a database?', answer: 'Start with how the data is read and written, what must work offline, and how much operational complexity your team can take on.' },
  { name: 'Write', question: 'Help me announce our beta without overpromising.', answer: 'Lead with what people can try today. Explain who the beta is for and give readers one clear next step.' },
  { name: 'Analyze', question: 'What patterns stand out in this customer feedback?', answer: 'Group the feedback by what users were trying to do. Separate recurring friction from individual requests.' },
  { name: 'Summarize', question: 'Pull the decisions and follow-ups out of these notes.', answer: 'List the decisions first, then pair each follow-up with its owner and due date where the notes include them.' },
] as const;

export function WelcomeShowcase() {
  const [selected, setSelected] = useState(0);
  const example = examples[selected] ?? examples[0];

  return (
    <section className={styles.workspace} aria-label="Kavora Pro interactive example">
      <div className={styles.workspaceBar}><strong>Kavora Pro</strong><span>Interactive example</span></div>
      <div className={styles.workspaceBody}>
        <div className={styles.modeList} role="group" aria-label="Example workflows">
          <p>WORKFLOWS</p>
          {examples.map(({ name }, index) => (
            <button key={name} type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}>{name}</button>
          ))}
        </div>
        <div className={styles.conversation}>
          <div aria-live="polite"><div key={example.name} className={styles.exchange}>
            <p className={styles.question}>{example.question}</p>
            <div className={styles.answer}><strong>Example response</strong><p>{example.answer}</p></div>
          </div></div>
          <Link className={styles.openWorkspace} href="/">Open workspace <span aria-hidden="true">↗</span></Link>
        </div>
      </div>
    </section>
  );
}
