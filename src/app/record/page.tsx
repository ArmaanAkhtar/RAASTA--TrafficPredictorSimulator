import type { Metadata } from 'next';
import TripRecorder from '@/components/record/TripRecorder';

export const metadata: Metadata = {
  title: 'Trip recorder · Raasta team',
  description: 'Record GPS trips in Karachi for the Raasta team.',
  robots: { index: false, follow: false },
};

export default function RecordPage() {
  return <TripRecorder />;
}
