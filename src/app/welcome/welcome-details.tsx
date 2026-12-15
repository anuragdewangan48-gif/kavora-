'use client';
import { useState } from 'react';
import styles from './welcome.module.css';
const brands = [['Supabase','Data & authentication'],['GitHub','Connected code'],['Vercel','Web delivery'],['Next.js','Application framework'],['React','Interface foundation']];
export function TechnologyRail() {
  const [paused,setPaused] = useState(false);
  return <section className={styles.technology} aria-label="Technology behind Kavora">
    <div className={`${styles.wrap} ${styles.railHeading}`}><h2>Technology behind Kavora.</h2><button type="button" aria-pressed={paused} onClick={() => setPaused(!paused)}>{paused ? 'Resume motion' : 'Pause motion'}</button></div>
    <div className={styles.railWindow}><div className={styles.brandTrack} data-paused={paused}>{[false,true].map(duplicate => <ul key={String(duplicate)} className={styles.brandGroup} aria-hidden={duplicate || undefined}>{brands.map(([name,detail],i) => <li key={name}><span>0{i+1}</span><strong>{name}</strong><p>{detail}</p></li>)}</ul>)}</div></div>
  </section>;
}
export function LandingCodeDemo() {
  const [preview,setPreview] = useState(false);
  return <figure className={`${styles.code} ${styles.codeDemo}`}>
    <figcaption className={styles.codeDemoHeader}><span>HTML · Example</span><div role="group" aria-label="Example view"><button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Code</button><button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button></div></figcaption>
    <div className={styles.codeCanvas}>{preview ? <div className={styles.renderedExample}><span>EXAMPLE OUTPUT</span><h3>Ready to launch</h3><p>Start with the essentials.</p></div> : <pre><code>{'<section>\n  <h1>Ready to launch</h1>\n  <p>Start with the essentials.</p>\n</section>'}</code></pre>}</div>
    <div className={styles.codeDemoFooter}><span>Kavora Pro</span><span>Code to preview</span></div>
  </figure>;
}
