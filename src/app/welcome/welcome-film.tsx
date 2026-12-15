'use client';

import { useEffect, useRef, useState } from 'react';
import styles from './welcome.module.css';

export function WelcomeFilm() {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const player = ref.current;
    if (!player || !('IntersectionObserver' in window)) return;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    let visible = false;
    let disposed = false;
    let attempted = false;
    let automaticallyStarted = false;
    const update = () => {
      if (preference.matches || !visible) {
        if (automaticallyStarted) {
          player.pause();
          automaticallyStarted = false;
        }
        return;
      }
      if (attempted || !player.paused) return;
      attempted = true;
      player.muted = true;
      void player.play().then(() => {
        automaticallyStarted = true;
        if (disposed || !visible || preference.matches) {
          player.pause();
          automaticallyStarted = false;
        }
      }).catch(() => {});
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      update();
    }, { threshold: 0.35 });
    observer.observe(player);
    preference.addEventListener('change', update);
    return () => {
      disposed = true;
      observer.disconnect();
      preference.removeEventListener('change', update);
      if (automaticallyStarted) player.pause();
    };
  }, []);
  return (
    <>
      <video ref={ref} controls muted playsInline preload="none" src="/kavora-showcase.mp4" aria-label="Kavora product film" onError={() => setFailed(true)}>
        <a href="/kavora-showcase.mp4">Open the product film</a>
      </video>
      {failed && <p className={styles.filmStatus}>The film couldn’t load. <a href="/kavora-showcase.mp4">Open the video directly</a>.</p>}
    </>
  );
}
