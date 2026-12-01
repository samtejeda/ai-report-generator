import type { ReactNode } from "react";

/**
 * A text input or select: 40 px high, 16 px text (so phones do not zoom in), a border that meets
 * the 3:1 rule against its surface (`input` is the field-line token), and the global focus ring.
 */
export const fieldClass =
  "h-10 w-full rounded-lg border border-input bg-card px-3 text-base text-foreground placeholder:text-muted-foreground disabled:opacity-60 aria-invalid:border-destructive";

/** Same look for a multi-line box. */
export const textareaClass =
  "min-h-24 w-full rounded-lg border border-input bg-card px-3 py-2 text-base text-foreground placeholder:text-muted-foreground disabled:opacity-60 read-only:opacity-70 aria-invalid:border-destructive";

const helpId = (id: string) => `${id}-help`;
const errorId = (id: string) => `${id}-error`;

/** The `aria-describedby` value for a control inside <Field id={id}>: its help and its error, when shown. */
export function fieldDescribedBy(id: string, shown: { help?: boolean; error?: boolean }): string | undefined {
  const ids = [shown.help ? helpId(id) : null, shown.error ? errorId(id) : null].filter(Boolean);
  return ids.length > 0 ? ids.join(" ") : undefined;
}

/**
 * A label, the control, optional help and an optional error, in one column. The control must carry
 * `id={id}` and `aria-describedby={fieldDescribedBy(id, { help: !!help, error: !!error })}` (and
 * `aria-invalid` when there is an error). The error is announced when it appears.
 */
export function Field({ id, label, help, error, children }: { id: string; label: ReactNode; help?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {help ? (
        <p id={helpId(id)} className="text-sm text-muted-foreground">
          {help}
        </p>
      ) : null}
      {error ? (
        <p id={errorId(id)} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
