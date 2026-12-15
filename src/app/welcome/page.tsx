import type { Metadata } from 'next';
import Link from 'next/link';
import styles from './welcome.module.css';
import { WelcomeShowcase } from './welcome-showcase';

export const metadata: Metadata = {
  title: 'Kavora — A workspace for better answers',
  description: 'Research, write, and make sense of complex work in Kavora.',
};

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
      <WelcomeShowcase />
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
