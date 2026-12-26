import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { StudioWorkspace } from '@/features/website-studio/components/StudioWorkspace';

export const metadata: Metadata = {
  title: 'Website Studio',
  description: 'Build, visually edit, and export a website with Kavora Website Studio.',
  robots: { index: false, follow: false },
};

export default async function StudioPage() {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return <StudioWorkspace nonce={nonce} />;
}
