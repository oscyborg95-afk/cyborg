import type { CSSProperties } from "react";
import {
  branchDisplayName,
  branchHue,
  findCourierBranch,
  phoneHref,
} from "@/lib/courier-branches";

// The courier branch holding a parcel, in that branch's own colour, with its
// phone number(s) one tap away. The same branch always wears the same colour,
// so a glance down the list shows which parcels sit together.
export function BranchChip({ branch, compact = false }: { branch: string; compact?: boolean }) {
  const known = findCourierBranch(branch);
  const name = branchDisplayName(branch);
  const style = { "--branch-hue": branchHue(branch) } as CSSProperties;
  const phones = known?.phones ?? [];
  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${compact ? "mt-1" : "mt-1.5"}`}>
      <span
        className="branch-chip inline-flex max-w-full items-center gap-1.5 rounded-full border-2 px-2 py-0.5 font-display text-xs font-extrabold"
        style={style}
        title={known?.email ? `${name} branch · ${known.email}` : `${name} branch`}
      >
        <span aria-hidden className="branch-chip-dot h-2 w-2 shrink-0 rounded-full" />
        <span className="truncate">{name}</span>
      </span>
      {phones.map((phone) => (
        <a
          key={phone}
          href={phoneHref(phone)}
          className="inline-flex min-h-6 items-center font-mono text-xs font-bold text-sky-dark underline-offset-2 hover:underline"
          aria-label={`Call ${name} branch on ${phone}`}
        >
          📞 {phone}
        </a>
      ))}
    </div>
  );
}
