import Link from 'next/link';
import { ArrowUpRight, Globe2 } from 'lucide-react';
import '@/styles/website-studio-launcher.css';

/** A direct, touch-friendly entry point from the Kavora welcome screen. */
export function WebsiteStudioLauncher() {
  return (
    <Link
      href="/studio"
      className="website-studio-launcher"
      aria-label="Build a website — open Website Studio"
    >
      <span className="website-studio-launcher-icon" aria-hidden="true">
        <Globe2 strokeWidth={1.75} focusable="false" />
      </span>
      <span className="website-studio-launcher-copy">
        <span className="website-studio-launcher-title">Build a website</span>
        <span className="website-studio-launcher-description">
          Design and edit with Website Studio
        </span>
      </span>
      <ArrowUpRight
        className="website-studio-launcher-arrow"
        strokeWidth={1.75}
        aria-hidden="true"
        focusable="false"
      />
    </Link>
  );
}
