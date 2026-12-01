import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

// Button hierarchy (DESIGN.md): primary = the one main action in a group (solid accent);
// secondary = every other action (surface, visible border); ghost and link = quiet extras;
// destructive = danger text on the surface with a danger border (never a filled red).
// 40 px high, and at phone width (below 640 px) every size is at least 44 px so it is easy to tap.
// The keyboard focus ring is the one global :focus-visible outline (app/globals.css).
const secondary = "border-input bg-card text-foreground hover:bg-soft"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent text-base font-medium transition-colors select-none disabled:pointer-events-none disabled:opacity-50 max-sm:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        secondary,
        // Kept as an alias of secondary so existing callers need no change.
        outline: secondary,
        ghost: "text-foreground hover:bg-soft",
        destructive: "border-destructive bg-card text-destructive hover:bg-destructive/10",
        link: "text-primary underline underline-offset-4 hover:no-underline",
      },
      size: {
        default: "h-10 gap-2 px-4",
        xs: "h-8 gap-1 px-2.5 text-sm",
        sm: "h-9 gap-1.5 px-3 text-sm",
        lg: "h-11 gap-2 px-5",
        icon: "size-10 max-sm:min-w-11",
        "icon-xs": "size-8 max-sm:min-w-11",
        "icon-sm": "size-9 max-sm:min-w-11",
        "icon-lg": "size-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
