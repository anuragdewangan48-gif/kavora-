import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { SharedStudioPreview } from '@/features/website-studio/components/SharedStudioPreview';

export const metadata: Metadata = {
  title: 'Shared website preview',
  description: 'An isolated, read-only Kavora Website Studio preview.',
  robots: { index: false, follow: false },
};

export default async function SharedStudioPage() {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return <SharedStudioPreview nonce={nonce} />;
}
