import type { Metadata } from 'next';
import Link from 'next/link';
import styles from './welcome.module.css';

export const metadata: Metadata = {
  title: 'Kavora — A workspace for better answers',
  description: 'Research, write, and make sense of complex work in Kavora.',
};

const workflows = [
  { name: 'Research', detail: 'Start with a question. Go deeper with a dedicated research mode.' },
  { name: 'Write', detail: 'Bring a rough brief and turn it into a draft you can work with.' },
  { name: 'Analyze', detail: 'Find patterns in notes, text, or data and see what matters.' },
  { name: 'Summarize', detail: 'Pull out the decisions, takeaways, and next steps from long material.' },
];

export default function WelcomePage() {
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <Link className={styles.wordmark} href="/welcome">Kavora</Link>
        <Link className={styles.cta} href="/sign-in?next=%2F">Get started</Link>
      </header>
      <section className={styles.hero} aria-labelledby="welcome-title">
        <div className={styles.stars} aria-hidden="true" />
        <p className={styles.eyebrow}>KAVORA WORKSPACE</p>
        <h1 id="welcome-title">Make room for<br />better answers.</h1>
        <p className={styles.lead}>Research a question, find the signal in your notes, or get a first draft on the page. Start with whatever you have.</p>
        <div className={styles.actions}>
          <Link className={styles.cta} href="/sign-in?next=%2F">Get started</Link>
          <Link className={styles.secondary} href="/">Open workspace</Link>
        </div>
      </section>
      <section className={styles.frame} aria-labelledby="workflow-title">
        <div className={styles.board}>
          <p className={styles.eyebrow}>WORKFLOWS</p>
          <h2 id="workflow-title">What are you working on?</h2>
          <ul className={styles.grid}>
            {workflows.map((workflow, index) => (
              <li key={workflow.name}>
                <span aria-hidden="true">0{index + 1}</span>
                <h3>{workflow.name}</h3>
                <p>{workflow.detail}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>
      <section className={styles.closing} aria-labelledby="closing-title">
        <h2 id="closing-title">Bring your next question.</h2>
        <Link className={styles.cta} href="/sign-in?next=%2F">Get started</Link>
      </section>
    </main>
  );
}
