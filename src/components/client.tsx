"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { SunsetLoader } from "@/components/SunsetLoader";
import { cn } from "@/lib/utils";

export function SubmitButton({
  children,
  className = "btn btn-primary",
  pendingText,
  confirm: confirmText,
  name,
  value,
  formAction,
  disabled,
  title,
}: {
  children: React.ReactNode;
  className?: string;
  pendingText?: string;
  confirm?: string;
  name?: string;
  value?: string;
  formAction?: (formData: FormData) => void | Promise<void>;
  /** Disable the button outright, on top of the automatic disable while the form is pending. */
  disabled?: boolean;
  /** Tooltip, normally the reason the button is disabled. */
  title?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      className={cn(className, disabled && "cursor-not-allowed opacity-50")}
      disabled={pending || disabled}
      title={title}
      name={name}
      value={value}
      formAction={formAction}
      onClick={(e) => {
        if (confirmText && !window.confirm(confirmText)) e.preventDefault();
      }}
    >
      {pending && <SunsetLoader size={18} tone="current" label={null} />}
      {pending && pendingText ? pendingText : children}
    </button>
  );
}

export function NavLink({
  href,
  children,
  exact = false,
  className,
  activeClassName = "bg-ink-900 text-white",
  inactiveClassName = "text-ink-600 hover:bg-ink-100 hover:text-ink-900",
}: {
  href: string;
  children: React.ReactNode;
  exact?: boolean;
  className?: string;
  activeClassName?: string;
  inactiveClassName?: string;
}) {
  const pathname = usePathname();
  const active = exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);
  return (
    <Link href={href} className={cn(className, active ? activeClassName : inactiveClassName)} aria-current={active ? "page" : undefined}>
      {children}
    </Link>
  );
}

/** Auto-submits its parent form when the value changes (used for inline selects in tables). */
export function AutoSubmitSelect({
  name,
  defaultValue,
  options,
  className = "input py-1.5 text-xs",
}: {
  name: string;
  defaultValue: string;
  options: { value: string; label: string }[];
  className?: string;
}) {
  return (
    <select name={name} defaultValue={defaultValue} className={className} onChange={(e) => e.currentTarget.form?.requestSubmit()}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/**
 * "Select all on this page" for the supplier browse grids, plus a live count of what is
 * ticked, so the admin can see how big the batch is before submitting it.
 *
 * A checkbox that drives other checkboxes needs the browser, so this is the only part of
 * bulk import that is client-side; the selection itself travels as ordinary form fields.
 */
/**
 * Live count of ticked products, for the bulk bar.
 *
 * Enhancement ONLY: it starts from the figure the server rendered, so if the JavaScript
 * never arrives the number is still right for the page as served. Nothing is gated on it.
 */
export function SelectedCount({ initial, limit }: { initial: number; limit: number }) {
  const [count, setCount] = useState(initial);

  useEffect(() => {
    const update = () =>
      setCount(
        Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="pick"]')).filter(
          (b) => !b.disabled && b.checked,
        ).length,
      );
    update();
    document.addEventListener("change", update);
    return () => document.removeEventListener("change", update);
  }, []);

  return (
    <span className={count > limit ? "text-amber-700" : "text-ink-500"}>
      {count} selected{count > limit ? ` — only the first ${limit} will be imported` : ""}
    </span>
  );
}

/**
 * "Select all on this page" that ticks the product checkboxes in the browser — no page
 * reload, so the chosen store (which lives in the import form, not the URL) is kept.
 * Replaces the old link to ?all=1, whose navigation discarded the store selection.
 */
export function SelectAllToggle({ limit }: { limit: number }) {
  const [count, setCount] = useState(0);
  const [total, setTotal] = useState(0);

  const boxes = () =>
    Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="pick"]')).filter((b) => !b.disabled);

  useEffect(() => {
    const update = () => {
      const all = boxes();
      setTotal(all.length);
      setCount(all.filter((b) => b.checked).length);
    };
    update();
    document.addEventListener("change", update);
    return () => document.removeEventListener("change", update);
  }, []);

  const toggleAll = (checked: boolean) => {
    for (const b of boxes()) b.checked = checked;
    setCount(checked ? boxes().length : 0);
  };

  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-ink-700">
      <input
        type="checkbox"
        className="h-4 w-4"
        checked={total > 0 && count === total}
        disabled={total === 0}
        onChange={(e) => toggleAll(e.currentTarget.checked)}
      />
      Select all on this page
      <span className={count > limit ? "ml-1 text-amber-700" : "ml-1 text-ink-500"}>
        {count} selected{count > limit ? ` — only the first ${limit} import` : ""}
      </span>
    </label>
  );
}
