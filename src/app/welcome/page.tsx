import type { Metadata } from 'next';
import Link from 'next/link';
import styles from './welcome.module.css';
import { WelcomeShowcase } from './welcome-showcase';

export const metadata: Metadata = {
  title: 'Kavora — Think beyond the prompt',
  description: 'A calm, capable workspace for research, writing, and complex thinking.',
};

export default function WelcomePage() {
  return (
    <main className={styles.page}>
      <div className={styles.ambient} aria-hidden="true" />
      <div className={styles.noise} aria-hidden="true" />

      <header className={styles.header}>
        <Link className={styles.wordmark} href="/welcome" aria-label="Kavora home">
          <span className={styles.mark} aria-hidden="true"><i /><i /><i /></span>
          <span>Kavora</span>
        </Link>
        <nav className={styles.nav} aria-label="Main navigation">
          <a href="#capabilities">Capabilities</a>
          <a href="#experience">Experience</a>
          <Link className={styles.navCta} href="/sign-in?next=%2F">Enter workspace <span aria-hidden="true">↗</span></Link>
        </nav>
      </header>

      <section className={styles.hero} aria-labelledby="welcome-title">
        <div className={styles.heroCopy}>
          <p className={styles.eyebrow}><span className={styles.liveDot} /> A new kind of thinking space</p>
          <h1 id="welcome-title">Make space for<br /><em>what matters.</em></h1>
          <p className={styles.lead}>Kavora turns scattered thoughts, research, and raw ideas into clear momentum—without getting in your way.</p>
          <div className={styles.actions}>
            <Link className={styles.primaryCta} href="/sign-in?next=%2F">Start thinking <span aria-hidden="true">→</span></Link>
            <Link className={styles.textCta} href="#experience">See the experience <span aria-hidden="true">↓</span></Link>
          </div>
          <div className={styles.proof}><span className={styles.avatarStack}><b>R</b><b>A</b><b>K</b></span><span>Built for curious minds</span><span className={styles.proofRule} /> <span>Private by default</span></div>
        </div>
        <div className={styles.heroVisual} aria-label="Kavora workspace preview">
          <div className={`${styles.orbit} ${styles.orbitOne}`} /><div className={`${styles.orbit} ${styles.orbitTwo}`} /><div className={`${styles.orbit} ${styles.orbitThree}`} />
          <div className={styles.coreGlow} />
          <div className={styles.floatingCard + ' ' + styles.cardTop}><span className={styles.cardKicker}>LIVE CONTEXT</span><strong>12 sources connected</strong><span className={styles.signal}><i /><i /><i /><i /><i /></span></div>
          <div className={styles.interfaceCard}>
            <div className={styles.windowBar}><span /><span /><span /><small>Kavora / new thought</small></div>
            <div className={styles.interfaceBody}>
              <span className={styles.interfaceLabel}>01 / SYNTHESIS</span>
              <h2>Find the signal<br /><span>in the noise.</span></h2>
              <div className={styles.interfaceLine} /><p>Bring your notes, questions, and half-formed ideas. Kavora helps you see what they are becoming.</p>
              <div className={styles.interfaceFooter}><span><i className={styles.pulse} /> Processing context</span><b>⌘ K</b></div>
            </div>
          </div>
          <div className={styles.floatingCard + ' ' + styles.cardBottom}><span className={styles.sparkIcon}>✦</span><div><span className={styles.cardKicker}>KAVORA PRO</span><strong>Deep research ready</strong></div><span className={styles.arrowBadge}>↗</span></div>
        </div>
      </section>

      <div className={styles.marquee} aria-hidden="true"><div><span>RESEARCH</span><i>✳</i><span>WRITE</span><i>✳</i><span>UNDERSTAND</span><i>✳</i><span>CREATE</span><i>✳</i><span>RESEARCH</span><i>✳</i><span>WRITE</span><i>✳</i></div></div>

      <WelcomeShowcase />

      <section className={styles.closing} aria-labelledby="closing-title">
        <p className={styles.eyebrow}>YOUR NEXT THOUGHT IS WAITING</p>
        <h2 id="closing-title">Less friction.<br /><em>More becoming.</em></h2>
        <Link className={styles.primaryCta} href="/sign-in?next=%2F">Open Kavora <span aria-hidden="true">↗</span></Link>
      </section>

      <footer className={styles.footer}>
        <Link className={styles.wordmark} href="/welcome"><span className={styles.mark} aria-hidden="true"><i /><i /><i /></span><span>Kavora</span></Link>
        <span>© 2026 Kavora Intelligence</span>
        <nav aria-label="Legal"><Link href="/terms">Terms</Link><Link href="/privacy">Privacy</Link></nav>
      </footer>
    </main>
  );
}
