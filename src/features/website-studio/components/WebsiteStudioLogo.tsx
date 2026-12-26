import '@/styles/website-studio-logo.css';

/** A colourful, website-focused mark for Website Studio entry points. */
export function WebsiteStudioLogo({ className = '' }: { className?: string }) {
  return (
    <span className={`website-studio-logo ${className}`.trim()} aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" focusable="false">
        <rect x="13" y="15" width="38" height="34" rx="9" fill="white" fillOpacity="0.96" />
        <path d="M13 25h38" stroke="#DDD6FE" strokeWidth="2" />
        <circle cx="19" cy="20" r="1.5" fill="#7C3AED" />
        <circle cx="24" cy="20" r="1.5" fill="#EC4899" />
        <circle cx="29" cy="20" r="1.5" fill="#F59E0B" />
        <rect x="20" y="32" width="17" height="4" rx="2" fill="#7C3AED" />
        <rect x="20" y="39" width="11" height="4" rx="2" fill="#EC4899" />
        <path
          d="M36 35l4 4-4 4"
          stroke="#F59E0B"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M49 8l1.4 4.6L55 14l-4.6 1.4L49 20l-1.4-4.6L43 14l4.6-1.4L49 8Z"
          fill="white"
          fillOpacity="0.92"
        />
      </svg>
    </span>
  );
}
