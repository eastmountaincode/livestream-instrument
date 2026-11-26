import type { Metadata } from 'next';
import './scratch.css';

export const metadata: Metadata = { title: 'Scratch · Cicada' };

export default function ScratchLayout({ children }: { children: React.ReactNode }) {
  return children;
}
