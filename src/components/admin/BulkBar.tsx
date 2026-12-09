import { SelectAllToggle, SubmitButton } from "@/components/client";

// The "select products, then import them together" bar on the supplier browse pages.
//
// Select-all is a LINK, not a JavaScript checkbox. The first version drove the per-card
// boxes from the browser, which meant that when the client bundle failed to load the master
// box still ticked itself — it is an ordinary checkbox, the browser toggles it — while every
// product box stayed empty and the counter sat at "0 selected". The control looked like it
// had worked and had done nothing.
//
// So selection lives in the URL instead: `?all=1` and the server renders every eligible card
// already ticked. That cannot desynchronise from what the page shows, works with no
// JavaScript at all, and survives a reload or a shared link. The live counter is the only
// client-side piece left, and nothing depends on it.

export function BulkBar({
  action,
  limit,
  /** Eligible (not-yet-imported) products rendered on this page. */
  selectable,
  /** Whether this page was rendered with everything pre-ticked. */
  allSelected,
  /** Same page, with and without `all=1`. */
  selectAllHref,
  clearHref,
  disabled,
  disabledTitle,
}: {
  action: (formData: FormData) => void | Promise<void>;
  limit: number;
  selectable: number;
  allSelected: boolean;
  selectAllHref: string;
  clearHref: string;
  disabled: boolean;
  disabledTitle?: string;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-ink-100 bg-white p-3 text-sm">
      {/* Client-side toggle: ticks the boxes in place with no reload, so the store picked in
          this form is kept. (Needs the page's JavaScript to be loading.) */}
      <SelectAllToggle limit={limit} />

      <span className="text-ink-400">
        {selectable} available here · up to {limit} per batch
      </span>

      <SubmitButton
        className="btn btn-primary ml-auto"
        formAction={action}
        pendingText="Importing…"
        disabled={disabled}
        title={disabled ? disabledTitle : undefined}
      >
        Import selected
      </SubmitButton>
    </div>
  );
}
