'use client';

import { useState } from 'react';
import styles from './welcome.module.css';

const workflows = [
  {
    name: 'Research',
    question: 'Review this repository and identify potential problems in its latest changes.',
    steps: ['Inspect connected files', 'Check the changes', 'Prepare a review summary'],
    result: 'Review summary',
    detail: 'Separate potential regressions from follow-up questions. Include file references and explain what to verify before merging.',
  },
  {
    name: 'Analyze',
    question: 'Find recurring themes in these customer feedback notes.',
    steps: ['Read the supplied notes', 'Group recurring observations', 'Separate findings from assumptions'],
    result: 'Analysis outline',
    detail: 'Group repeated friction by the task users were trying to complete, then list the open questions and suggested next steps.',
  },
  {
    name: 'Write',
    question: 'Turn these rough notes into a clear beta announcement.',
    steps: ['Read the brief', 'Organize the key points', 'Draft the announcement'],
    result: 'Draft approach',
    detail: 'Lead with what people can try today. Explain who the beta is for and give readers one clear next step.',
  },
] as const;

export function WelcomeShowcase() {
  const [selected, setSelected] = useState(0);
  const workflow = workflows[selected] ?? workflows[0];
  return (
    <section className={styles.workflowPreview} aria-label="Kavora Pro workflow example">
      <header className={styles.workflowHeader}><strong>Kavora Pro</strong><span>Illustrative workflow · not a live execution</span></header>
      <div className={styles.workflowModes} role="group" aria-label="Choose a workflow example">
        {workflows.map(({ name }, index) => <button key={name} type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}>{name}</button>)}
      </div>
      <div className={styles.workflowContent} aria-live="polite">
        <div key={workflow.name} className={styles.workflowExchange}>
          <p className={styles.workflowQuestion}>{workflow.question}</p>
          <div className={styles.workflowResult}>
            <ol aria-label="Example workflow steps">{workflow.steps.map((step) => <li key={step}><span aria-hidden="true">✓</span>{step}<small>Example step</small></li>)}</ol>
            <h3>{workflow.result}</h3><p>{workflow.detail}</p>
          </div>
        </div>
      </div>
    </section>
  );
}
