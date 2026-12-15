'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import styles from './welcome.module.css';

const brands = ['Supabase', 'GitHub', 'Vercel', 'Next.js', 'React', 'Tailwind CSS'];
const prompts = ['Compare database options for my app.', 'Draft a launch announcement from these notes.', 'Find patterns in customer feedback.', 'Summarize the decisions from this meeting.'];
const modes = ['Research', 'Write', 'Analyze', 'Summarize'];
const movie = '/kavora-showcase.mp4';

export function WelcomeShowcase() {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    const player = video.current;
    if (!player || !('IntersectionObserver' in window)) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || motion.matches) return;
      player.muted = true;
      void player.play().catch(() => {});
      observer.disconnect();
    }, { threshold: 0.35 });
    observer.observe(player);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <section className={styles.cinema} aria-label="Kavora in motion">
        <p className={styles.eyebrow}>KAVORA IN MOTION</p>
        <div className={styles.screen}>
          {failed ? <p>Video unavailable. <a href={movie}>Open the video directly</a>.</p> : <video ref={video} src={movie} controls muted playsInline preload="metadata" aria-label="Kavora showcase video" onError={() => setFailed(true)} />}
        </div>
      </section>
      <section className={styles.showcase} aria-labelledby="stack-title">
        <p className={styles.eyebrow}>UNDER THE HOOD</p>
        <div className={styles.stackHeading}>
          <h2 id="stack-title">Technology behind Kavora.</h2>
          <button type="button" className={styles.secondary} aria-pressed={paused} onClick={() => setPaused((value) => !value)}>{paused ? 'Resume motion' : 'Pause motion'}</button>
        </div>
        <div className={styles.stackRail}>
          <div className={styles.track} data-paused={paused}>
            {[false, true].map((duplicate) => <ul className={styles.stackTiles} key={String(duplicate)} aria-hidden={duplicate || undefined}>{brands.map((brand) => <li key={brand}>{brand}</li>)}</ul>)}
          </div>
        </div>
      </section>
      <section className={styles.modelDemo} aria-labelledby="model-demo-title">
        <p className={styles.eyebrow}>INTERACTIVE DEMO</p>
        <h2 id="model-demo-title">See how Kavora Pro starts.</h2>
        <div className={styles.promptControls} role="group" aria-label="Choose an example">
          {modes.map((mode, index) => <button key={mode} type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}>{mode}</button>)}
        </div>
        <div className={styles.demoStage}>
          <div className={styles.liveComposer}>
            <div className={styles.demoBar}><strong>Kavora Pro</strong><span>Example prompt</span></div>
            <div aria-live="polite"><p key={selected} className={styles.demoExchange}>{prompts[selected]}</p></div>
            <Link className={styles.cta} href="/">Open Kavora ↗</Link>
          </div>
        </div>
      </section>
    </>
  );
}
