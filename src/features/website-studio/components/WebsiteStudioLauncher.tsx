import Link from 'next/link';
import { WebsiteStudioLogo } from './WebsiteStudioLogo';
import '@/styles/website-studio-launcher.css';

/** A compact, touch-friendly entry point from the Kavora welcome screen. */
export function WebsiteStudioLauncher() {
  return (
    <Link
      href="/studio"
      className="website-studio-launcher"
      aria-label="Build a website — open Website Studio"
    >
      <WebsiteStudioLogo className="website-studio-launcher-icon" />
      <span className="website-studio-launcher-title">Build a website</span>
    </Link>
  );
}
