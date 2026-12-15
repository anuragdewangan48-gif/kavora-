import type { Metadata } from 'next';
import Link from 'next/link';
import { WelcomeShowcase } from './welcome-showcase';
import styles from './welcome.module.css';

export const metadata: Metadata = {
  title: 'Kavora — From question to working answer',
  description: 'Research, write, analyze, and build in the Kavora workspace.',
};

const links = [['Explore', '#explore'], ['Capabilities', '#capabilities'], ['Film', '#film']];

export default function WelcomePage() {
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.nav}>
          <Link href="/welcome" className={styles.brand}>Kavora</Link>
          <nav aria-label="Main navigation" className={styles.desktopNav}>
            {links.map(([label, href]) => <a key={href} href={href}>{label}</a>)}
          </nav>
          <details className={styles.mobileNav}>
            <summary aria-label="Navigation menu"><span /><span /></summary>
            <nav aria-label="Mobile navigation">
              {links.map(([label, href]) => <a key={href} href={href}>{label}</a>)}
              <Link href="/sign-in?next=%2F">Get started</Link>
            </nav>
          </details>
          <Link className={`${styles.primary} ${styles.navCta}`} href="/sign-in?next=%2F">Get started</Link>
        </div>
      </header>

      <section className={`${styles.wrap} ${styles.hero}`} aria-labelledby="welcome-title">
        <p className={styles.eyebrow}>THE KAVORA WORKSPACE</p>
        <h1 id="welcome-title">From question to<br />working answer.</h1>
        <p className={styles.lead}>Research what you don’t know. Shape what you do. Work with answers, drafts, and code in the same conversation.</p>
        <div className={styles.actions}>
          <Link className={styles.primary} href="/sign-in?next=%2F">Get started</Link>
          <a className={styles.secondary} href="#explore">Explore the workspace <span aria-hidden="true">↓</span></a>
        </div>
        <div id="explore" className={styles.stage}><WelcomeShowcase /></div>
      </section>

      <section className={`${styles.wrap} ${styles.stack}`} aria-label="Technology behind Kavora">
        <p className={styles.eyebrow}>TECHNOLOGY BEHIND KAVORA</p>
        <ul>{['Supabase', 'GitHub', 'Vercel', 'Next.js', 'React'].map((name) => <li key={name}>{name}</li>)}</ul>
      </section>

      <div id="capabilities" className={styles.features}>
        <section className={`${styles.wrap} ${styles.editorial}`} aria-labelledby="research-title">
          <div><p className={styles.eyebrow}>01 / DEEP RESEARCH</p><h2 id="research-title">Follow the question further.</h2><p>Start with a focused question and use Deep Research when the answer calls for a closer look.</p></div>
          <figure className={styles.brief}><figcaption>Example research brief</figcaption><h3>Choose a database for an offline-first app</h3><ol><li>Define the sync and conflict requirements.</li><li>Compare the operational trade-offs.</li><li>Identify what to verify in a prototype.</li></ol></figure>
        </section>
        <section className={`${styles.wrap} ${styles.writing}`} aria-labelledby="writing-title">
          <p className={styles.eyebrow}>02 / WRITING</p><h2 id="writing-title">Give rough thoughts a useful shape.</h2>
          <p>Bring the fragments you have. Start with a brief, draft something concrete, and refine it in the same chat.</p>
          <blockquote><span>EXAMPLE DRAFT</span><p>“We’re opening the beta to a small group so we can learn what works before rolling it out more widely.”</p></blockquote>
        </section>
        <section className={`${styles.wrap} ${styles.analysis}`} aria-labelledby="analysis-title">
          <div><p className={styles.eyebrow}>03 / ANALYSIS</p><h2 id="analysis-title">Find the signal in the details.</h2><p>Turn notes, feedback, and pasted data into observations you can examine and act on.</p></div>
          <dl className={styles.index}><div><dt>01</dt><dd>Separate observations from assumptions</dd></div><div><dt>02</dt><dd>Identify recurring themes</dd></div><div><dt>03</dt><dd>Summarize decisions and next steps</dd></div></dl>
        </section>
        <section className={`${styles.wrap} ${styles.codeSection}`} aria-labelledby="code-title">
          <div><p className={styles.eyebrow}>04 / CODE</p><h2 id="code-title">See what the code does.</h2><p>Copy code blocks from chat or open an isolated preview for HTML, without leaving the conversation.</p></div>
          <figure className={styles.code}><figcaption>HTML · Example</figcaption><pre><code>{'<section>\n  <h1>Ready to launch</h1>\n  <p>Start with the essentials.</p>\n</section>'}</code></pre></figure>
        </section>
      </div>

      <section id="film" className={`${styles.wrap} ${styles.film}`} aria-labelledby="film-title">
        <p className={styles.eyebrow}>PRODUCT FILM</p><h2 id="film-title">Kavora in motion.</h2>
        <video controls playsInline preload="none" src="/kavora-showcase.mp4" aria-label="Kavora product film"><a href="/kavora-showcase.mp4">Open the product film</a></video>
      </section>
      <section className={styles.closing} aria-labelledby="closing-title"><div className={styles.wrap}>
        <p className={styles.eyebrow}>YOUR NEXT CONVERSATION</p><h2 id="closing-title">Bring the question you’re working on.</h2>
        <p>Start with a prompt, a draft, or a problem you haven’t figured out yet.</p>
        <Link className={styles.primary} href="/sign-in?next=%2F">Get started</Link>
      </div></section>
      <footer className={`${styles.wrap} ${styles.footer}`}>
        <Link className={styles.brand} href="/welcome">Kavora</Link>
        <nav aria-label="Footer"><Link href="/">Workspace</Link><Link href="/terms">Terms</Link><Link href="/privacy">Privacy &amp; data protection</Link></nav>
      </footer>
    </main>
  );
}
