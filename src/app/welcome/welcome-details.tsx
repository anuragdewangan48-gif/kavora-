'use client';
import { useState } from 'react';
import styles from './welcome.module.css';
const brands = [['Supabase','Data & authentication'],['GitHub','Connected code'],['Vercel','Web delivery'],['Next.js','Application framework'],['React','Interface foundation']];
export function TechnologyRail() {
  return <section className={styles.compactTechnology} aria-label="Technology behind Kavora">
    <p className={styles.eyebrow}>TECHNOLOGY BEHIND KAVORA</p>
    <ul>{brands.map(([name]) => <li key={name}>{name}</li>)}</ul>
  </section>;
}
const exampleCode = '<section>\n  <h1>Ready to launch</h1>\n  <p>Start with the essentials.</p>\n</section>';
export function LandingCodeDemo() {
  const [copyStatus, setCopyStatus] = useState('Copy code');
  const [preview,setPreview] = useState(false);
  return <figure className={`${styles.code} ${styles.codeDemo}`}>
    <figcaption className={styles.codeDemoHeader}><span>HTML · Example</span><button type="button" onClick={() => { void navigator.clipboard.writeText(exampleCode).then(() => setCopyStatus('Copied')).catch(() => setCopyStatus('Copy failed')); }}><span aria-live="polite">{copyStatus}</span></button><div role="group" aria-label="Example view"><button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Code</button><button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button></div></figcaption>
    <div className={styles.codeCanvas}>{preview ? <div className={styles.renderedExample}><span>EXAMPLE OUTPUT</span><h3>Ready to launch</h3><p>Start with the essentials.</p></div> : <pre><code>{exampleCode}</code></pre>}</div>
    <div className={styles.codeDemoFooter}><span>Kavora Pro</span><span>Code to preview</span></div>
  </figure>;
}
