import type { Metadata } from 'next';
import Link from 'next/link';
import styles from './welcome.module.css';

export const metadata: Metadata = {
  title: 'Kavora — A workspace for better answers',
  description: 'Research, write, and make sense of complex work in Kavora.',
};

const demoVideo = 'https://raw.githubusercontent.com/areebausaf742-design/kavora-/9ebf911ea8861e46b2bff83e616bd59642e6dc54/gemini-omni-1.2-flash_a_Create_a_premium%2C_ci.mp4';

const examples = [
  ['Research', 'What should I compare before choosing a database?'],
  ['Write', 'Turn these rough notes into a clear launch announcement.'],
  ['Analyze', 'What patterns stand out in this feedback?'],
  ['Summarize', 'Pull the decisions and next steps from these meeting notes.'],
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
      <section className={styles.frame} aria-label="Kavora showcase video">
        <video className={styles.video} src={demoVideo} controls playsInline preload="none" aria-label="Kavora showcase video">
          <a href={demoVideo}>Open the showcase video</a>
        </video>
      </section>
      <section className={styles.showcase} aria-labelledby="showcase-title">
        <p className={styles.eyebrow}>EXAMPLE PROMPTS</p>
        <h2 id="showcase-title">A different question every time.</h2>
        <div className={styles.rail} tabIndex={0} aria-label="Scrollable Kavora prompt examples">
          <div className={styles.track}>
            {[false, true].map((duplicate) => (
              <ul className={styles.tiles} key={String(duplicate)} aria-hidden={duplicate || undefined}>
                {examples.map(([label, question]) => (
                  <li key={label}><strong>{label}</strong><p>{question}</p></li>
                ))}
              </ul>
            ))}
          </div>
        </div>
      </section>
      <section className={styles.modelDemo} aria-labelledby="model-demo-title">
        <p className={styles.eyebrow}>KAVORA PRO</p>
        <h2 id="model-demo-title">Start with a real question.</h2>
        <div className={styles.composerDemo}>
          <span className={styles.demoLabel}>Illustrative prompt</span>
          <p>Help me turn a rough idea into a plan I can share with my team.</p>
          <div className={styles.demoBar}><strong>Kavora Pro</strong><Link href="/">Try in Kavora <span aria-hidden="true">↗</span></Link></div>
        </div>
      </section>
      <section className={styles.closing} aria-labelledby="closing-title">
        <h2 id="closing-title">Bring your next question.</h2>
        <Link className={styles.cta} href="/sign-in?next=%2F">Get started</Link>
      </section>
      <footer className={styles.footer}>
        <Link href="/welcome">Kavora</Link>
        <nav aria-label="Legal">
          <Link href="/terms">Terms of use</Link>
          <Link href="/privacy">Privacy &amp; data protection</Link>
        </nav>
      </footer>
    </main>
  );
}
