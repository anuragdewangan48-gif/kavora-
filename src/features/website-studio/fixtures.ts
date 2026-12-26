import type { StudioFile, WebsiteProject } from './types';

export const DEFAULT_PROJECT_ID = 'project-north-form';
export const DEFAULT_PROJECT_TIMESTAMP = '2026-01-01T00:00:00.000Z';

const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="North & Form is an independent architecture practice shaping thoughtful spaces." />
    <title>North & Form — Spaces with intention</title>
  </head>
  <body>
    <header class="site-header" data-studio-id="site-header">
      <a class="wordmark" href="#top" data-studio-id="brand">NORTH <span>&</span> FORM</a>
      <nav class="site-nav" aria-label="Primary navigation" data-studio-id="primary-navigation">
        <a href="#work" data-studio-id="nav-work">Work</a>
        <a href="#studio" data-studio-id="nav-studio">Studio</a>
        <a href="#contact" data-studio-id="nav-contact">Contact</a>
      </nav>
      <a class="header-link" href="#contact" data-studio-id="header-contact">Start a project <span aria-hidden="true">↗</span></a>
    </header>

    <main id="top">
      <section class="hero" data-studio-id="hero-section">
        <div class="hero-copy" data-studio-id="hero-copy">
          <p class="eyebrow" data-studio-id="hero-eyebrow">Independent architecture practice · Copenhagen</p>
          <h1 data-studio-id="hero-title">Spaces with<br /><em>intention.</em></h1>
          <p class="hero-description" data-studio-id="hero-description">We shape thoughtful homes, workplaces, and public places that feel inevitable from the first sketch.</p>
          <a class="text-link" href="#work" data-studio-id="hero-link">Explore selected work <span aria-hidden="true">→</span></a>
        </div>
        <div class="hero-art" data-studio-id="hero-art" aria-label="Abstract architectural composition">
          <svg viewBox="0 0 640 720" role="img" aria-label="Geometric study of a courtyard house" focusable="false">
            <rect width="640" height="720" fill="#d9ded4" />
            <rect x="52" y="54" width="536" height="612" fill="#eeeae1" />
            <rect x="98" y="112" width="218" height="410" fill="#26332e" />
            <rect x="316" y="212" width="224" height="310" fill="#b7c2b2" />
            <rect x="150" y="166" width="114" height="148" fill="#f5f1e8" />
            <rect x="350" y="270" width="154" height="126" fill="#f5f1e8" />
            <circle cx="478" cy="126" r="62" fill="#d2a16f" />
            <path d="M52 666 270 486 588 666Z" fill="#c4ccbf" />
            <path d="M98 522h218v100H98z" fill="#1c2722" />
            <path d="M316 522h224v100H316z" fill="#899b88" />
            <path d="M52 54h536M52 666h536" stroke="#26332e" stroke-width="2" />
          </svg>
          <span class="art-caption" data-studio-id="art-caption">House No. 04 / 2026</span>
        </div>
      </section>

      <section class="work-section" id="work" data-studio-id="work-section">
        <div class="section-heading" data-studio-id="work-heading">
          <p class="eyebrow" data-studio-id="work-eyebrow">Selected work</p>
          <h2 data-studio-id="work-title">A practice of listening,<br />then making.</h2>
        </div>
        <div class="project-grid" data-studio-id="project-grid">
          <article class="project-card" data-studio-id="project-card-courtyard">
            <div class="project-image project-image-one" aria-hidden="true"><span></span></div>
            <p data-studio-id="project-card-courtyard-meta">Residential · 2025</p>
            <h3 data-studio-id="project-card-courtyard-title">Courtyard House</h3>
          </article>
          <article class="project-card" data-studio-id="project-card-library">
            <div class="project-image project-image-two" aria-hidden="true"><span></span></div>
            <p data-studio-id="project-card-library-meta">Public · 2024</p>
            <h3 data-studio-id="project-card-library-title">The Reading Room</h3>
          </article>
        </div>
      </section>

      <section class="studio-note" id="studio" data-studio-id="studio-section">
        <p class="eyebrow" data-studio-id="studio-eyebrow">Our approach</p>
        <blockquote data-studio-id="studio-quote">“Good architecture begins with attention to the ordinary.”</blockquote>
        <p data-studio-id="studio-copy">We work slowly, collaborate closely, and let each place reveal its own logic.</p>
      </section>
    </main>

    <footer class="site-footer" id="contact" data-studio-id="site-footer">
      <div data-studio-id="footer-copy">
        <p class="eyebrow" data-studio-id="footer-eyebrow">Have a place in mind?</p>
        <h2 data-studio-id="footer-title">Let’s make it matter.</h2>
      </div>
      <a href="mailto:studio@northandform.example" data-studio-id="footer-link">studio@northandform.example <span aria-hidden="true">↗</span></a>
      <p class="footer-meta" data-studio-id="footer-meta">Copenhagen · Denmark &nbsp; / &nbsp; Available worldwide</p>
    </footer>
  </body>
</html>`;

const stylesCss = `:root {
  --ink: #26332e;
  --paper: #f5f2eb;
  --sage: #b7c2b2;
  --clay: #d2a16f;
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font-family: Arial, Helvetica, sans-serif;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; text-decoration: none; }
.site-header {
  align-items: center;
  display: flex;
  justify-content: space-between;
  margin: 0 auto;
  max-width: 1440px;
  padding: 30px 56px;
}
.wordmark { font-size: 14px; font-weight: 700; letter-spacing: .14em; }
.wordmark span { color: #8a9b87; font-weight: 400; }
.site-nav { display: flex; gap: 34px; font-size: 13px; }
.site-nav a:hover, .text-link:hover { opacity: .62; }
.header-link { border-bottom: 1px solid var(--ink); font-size: 13px; padding-bottom: 5px; }
.hero {
  display: grid;
  gap: 64px;
  grid-template-columns: minmax(0, 1fr) minmax(360px, .9fr);
  margin: 0 auto;
  max-width: 1440px;
  min-height: 690px;
  padding: 54px 56px 72px;
}
.hero-copy { align-self: center; padding-bottom: 30px; }
.eyebrow {
  font-size: 11px;
  letter-spacing: .14em;
  line-height: 1.5;
  margin: 0 0 26px;
  text-transform: uppercase;
}
h1, h2, h3, blockquote { font-family: Georgia, 'Times New Roman', serif; font-weight: 400; }
h1 { font-size: clamp(64px, 7vw, 108px); letter-spacing: -.065em; line-height: .94; margin: 0; }
h1 em { color: #7f927b; font-weight: 400; }
.hero-description { font-size: 16px; line-height: 1.75; margin: 34px 0 30px; max-width: 410px; }
.text-link { border-bottom: 1px solid var(--ink); display: inline-block; font-size: 13px; padding-bottom: 7px; }
.text-link span { margin-left: 20px; }
.hero-art { align-self: stretch; min-height: 540px; position: relative; }
.hero-art svg { display: block; height: 100%; object-fit: cover; width: 100%; }
.art-caption { bottom: 16px; font-size: 10px; left: 18px; letter-spacing: .12em; position: absolute; text-transform: uppercase; }
.work-section { border-top: 1px solid #c9cec4; padding: 90px 56px; }
.section-heading { align-items: end; display: flex; justify-content: space-between; }
.section-heading h2 { font-size: clamp(38px, 4vw, 64px); letter-spacing: -.045em; line-height: 1.05; margin: 0; }
.project-grid { display: grid; gap: 28px; grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 64px; }
.project-card p { font-size: 11px; letter-spacing: .1em; margin: 18px 0 8px; text-transform: uppercase; }
.project-card h3 { font-size: 28px; margin: 0; }
.project-image { height: 340px; overflow: hidden; position: relative; }
.project-image-one { background: #cbd2c5; }
.project-image-one span { background: #26332e; bottom: 0; height: 72%; left: 12%; position: absolute; width: 52%; }
.project-image-one::after { background: #f5f2eb; content: ''; height: 34%; position: absolute; right: 10%; top: 12%; width: 28%; }
.project-image-two { background: #d9c7b3; }
.project-image-two span { border: 22px solid #f5f2eb; border-radius: 50% 50% 0 0; bottom: 0; height: 78%; left: 24%; position: absolute; width: 52%; }
.studio-note { background: #26332e; color: var(--paper); padding: 100px 56px; }
.studio-note blockquote { font-size: clamp(34px, 4vw, 58px); letter-spacing: -.035em; line-height: 1.15; margin: 0; max-width: 900px; }
.studio-note > p:last-child { font-size: 15px; line-height: 1.7; margin: 32px 0 0; max-width: 480px; }
.site-footer { padding: 80px 56px 36px; }
.site-footer h2 { font-size: clamp(44px, 6vw, 82px); letter-spacing: -.05em; margin: 0; }
.site-footer > a { border-bottom: 1px solid var(--ink); display: inline-block; font-size: 14px; margin-top: 42px; padding-bottom: 6px; }
.footer-meta { font-size: 11px; margin-top: 90px; opacity: .65; }

@media (max-width: 800px) {
  .site-header { padding: 24px; }
  .site-nav { display: none; }
  .hero { gap: 36px; grid-template-columns: 1fr; padding: 42px 24px 54px; }
  .hero-art { min-height: 440px; }
  h1 { font-size: clamp(58px, 15vw, 84px); }
  .work-section, .studio-note, .site-footer { padding-left: 24px; padding-right: 24px; }
  .project-grid { grid-template-columns: 1fr; }
  .section-heading { align-items: start; display: block; }
}
`;

const scriptJs = `document.querySelectorAll('a[href^="#"]').forEach((link) => {
  link.addEventListener('click', (event) => {
    const target = document.querySelector(link.getAttribute('href'));
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView({ behavior: 'smooth' });
  });
});`;

export function createDefaultProject(): WebsiteProject {
  const files: StudioFile[] = [
    { path: 'index.html', content: indexHtml, language: 'html' },
    { path: 'styles.css', content: stylesCss, language: 'css' },
    { path: 'script.js', content: scriptJs, language: 'javascript' },
    {
      path: 'README.md',
      content: `# North & Form\n\nA static website project created in Kavora Website Studio.\n\n- \`index.html\` — page structure and content\n- \`styles.css\` — visual system and responsive layout\n- \`script.js\` — progressive enhancement\n`,
      language: 'markdown',
    },
  ];
  return {
    id: DEFAULT_PROJECT_ID,
    name: 'North & Form',
    files,
    createdAt: DEFAULT_PROJECT_TIMESTAMP,
    updatedAt: DEFAULT_PROJECT_TIMESTAMP,
  };
}

export function createBlankProject(name: string, id: string, now: string): WebsiteProject {
  const safeName = name.trim() || 'Untitled website';
  return {
    id,
    name: safeName,
    createdAt: now,
    updatedAt: now,
    files: [
      {
        path: 'index.html',
        language: 'html',
        content: `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${safeName.replace(/[<>&]/g, '')}</title>\n  </head>\n  <body>\n    <main data-studio-id="page-main">\n      <p data-studio-id="page-eyebrow">A new beginning</p>\n      <h1 data-studio-id="page-title">Start with an idea.</h1>\n      <p data-studio-id="page-copy">Ask Kavora to shape this page, or select any element to make it yours.</p>\n    </main>\n  </body>\n</html>`,
      },
      {
        path: 'styles.css',
        language: 'css',
        content: `body {\n  background: #f5f2eb;\n  color: #26332e;\n  font-family: Arial, Helvetica, sans-serif;\n  margin: 0;\n}\nmain {\n  margin: 0 auto;\n  max-width: 760px;\n  padding: 96px 32px;\n}\nh1 {\n  font-family: Georgia, 'Times New Roman', serif;\n  font-size: 72px;\n  font-weight: 400;\n  letter-spacing: -.05em;\n  line-height: 1;\n}`,
      },
      { path: 'script.js', language: 'javascript', content: '// Add progressive enhancement here.\n' },
      { path: 'README.md', language: 'markdown', content: `# ${safeName}\n\nA new static website project.\n` },
    ],
  };
}
