'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import styles from './welcome.module.css';

const capabilities = [
  { index: '01', title: 'Research deeply', body: 'Trace a question across the web, your files, and the context you already built.', accent: 'violet' },
  { index: '02', title: 'Write clearly', body: 'Move from a blank page to a strong first draft without losing your voice.', accent: 'cyan' },
  { index: '03', title: 'See connections', body: 'Surface the patterns hiding between ideas, conversations, and decisions.', accent: 'lime' },
];

const prompts = [
  { label: 'Research', prompt: 'Map the strongest arguments around climate adaptation.', response: 'I found 18 relevant sources and grouped the signal into 4 themes.' },
  { label: 'Write', prompt: 'Turn these rough notes into a sharp launch narrative.', response: 'Here is a clear, confident first draft with your voice intact.' },
  { label: 'Understand', prompt: 'What are the decisions hiding in this meeting?', response: 'Three decisions emerged, along with two owners and a next step.' },
];

export function WelcomeShowcase() {
  const stage = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    const onMove = (event: PointerEvent) => {
      const rect = node.getBoundingClientRect();
      node.style.setProperty('--mx', `${((event.clientX - rect.left) / rect.width) * 100}%`);
      node.style.setProperty('--my', `${((event.clientY - rect.top) / rect.height) * 100}%`);
    };
    node.addEventListener('pointermove', onMove);
    return () => node.removeEventListener('pointermove', onMove);
  }, []);

  return (
    <>
      <section className={styles.capabilities} id="capabilities" aria-labelledby="capabilities-title">
        <div className={styles.sectionIntro}><p className={styles.eyebrow}>A CALMER KIND OF POWER</p><h2 id="capabilities-title">Everything you need<br /><em>to go further.</em></h2></div>
        <div className={styles.capabilityGrid}>{capabilities.map((item) => <article className={`${styles.capability} ${styles[item.accent]}`} key={item.index}><span className={styles.capabilityIndex}>{item.index}</span><div className={styles.capabilityIcon} aria-hidden="true">{item.accent === 'violet' ? '⌁' : item.accent === 'cyan' ? '◌' : '✦'}</div><h3>{item.title}</h3><p>{item.body}</p><span className={styles.capabilityArrow}>↗</span></article>)}</div>
      </section>

      <section className={styles.experience} id="experience" aria-labelledby="experience-title">
        <div className={styles.experienceCopy}><p className={styles.eyebrow}>THE KAVORA EXPERIENCE</p><h2 id="experience-title">Start anywhere.<br /><em>Go everywhere.</em></h2><p>Good work rarely begins with a perfect prompt. Kavora is designed for the messy middle—the moment where a question becomes a direction.</p><Link className={styles.textCta} href="/sign-in?next=%2F">Enter your workspace <span aria-hidden="true">→</span></Link></div>
        <div className={styles.demoWrap} ref={stage}>
          <div className={styles.demoSpotlight} aria-hidden="true" />
          <div className={styles.demoWindow}>
            <div className={styles.demoHeader}><span className={styles.windowDots}><i /><i /><i /></span><span className={styles.demoTitle}><span className={styles.miniMark}>✦</span> New thread</span><span className={styles.demoMenu}>•••</span></div>
            <div className={styles.demoContent}><span className={styles.demoEyebrow}>KAVORA / {prompts[selected].label.toUpperCase()}</span><p className={styles.prompt}>{prompts[selected].prompt}</p><div className={styles.response}><span className={styles.responseMark}>✦</span><div><span className={styles.responseLabel}>KAVORA</span><p>{prompts[selected].response}</p></div></div><div className={styles.demoComposer}><span>Ask a follow-up...</span><b>↑</b></div></div>
          </div>
          <div className={styles.promptTabs} role="tablist" aria-label="Kavora examples">{prompts.map((item, index) => <button key={item.label} type="button" role="tab" aria-selected={selected === index} onClick={() => setSelected(index)}>{item.label}<span>0{index + 1}</span></button>)}</div>
        </div>
      </section>
    </>
  );
}
