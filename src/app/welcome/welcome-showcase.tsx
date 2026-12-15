import styles from './welcome.module.css';

export function WelcomeShowcase() {
  return (
    <figure className={styles.composerVisual} aria-label="Illustration of the Kavora Pro composer">
      <div className={styles.composerFace}>
        <p>Ask Kavora</p>
        <figcaption className={styles.composerBar}>
          <strong>Kavora Pro</strong>
          <span className={styles.composerGlyph} aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 18V6m-5 5 5-5 5 5" />
            </svg>
          </span>
        </figcaption>
      </div>
    </figure>
  );
}
