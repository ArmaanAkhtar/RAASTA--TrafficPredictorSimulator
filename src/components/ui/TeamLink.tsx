// Small, low-key entry to the team-only GPS trip recorder.
import Link from 'next/link';

export default function TeamLink({ className = '' }: { className?: string }) {
  return (
    <p className={`text-[11px] text-[#8f9bb8]/70 ${className}`}>
      <span className="uppercase tracking-[0.12em]">Team</span>
      <span className="mx-1.5 text-[#1f2a44]">·</span>
      <Link href="/record" prefetch={false} className="underline-offset-4 hover:text-[#7cc4ff] hover:underline">
        Record a trip
      </Link>
    </p>
  );
}
