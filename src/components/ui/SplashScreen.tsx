export function SplashScreen() {
  return (
    <div
      aria-hidden="true"
      className="kavora-splash-screen pointer-events-none fixed inset-0 z-[9999] place-items-center bg-background text-foreground"
    >
      <span className="kavora-splash-wordmark font-heading text-5xl font-bold leading-none tracking-tighter sm:text-6xl">
        Kavora
      </span>
    </div>
  );
}
