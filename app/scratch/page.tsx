'use client';

import dynamic from 'next/dynamic';

const ScratchInstrument = dynamic(() => import('../../src/components/ScratchInstrument'), { ssr: false });

export default function Page() {
  return <ScratchInstrument />;
}
