# DESIGN.md: "Calm paper"

The product's own look, chosen by Sam on 2026-12-01 (mood A). Quiet, document-like, roomy: a page
of paper with thin lines, one muted green, and serif headings. Reference only; nothing here is
copied from another app. The wording on screen belongs to the practice owner and is not part of
this file.

`lib/ui/design-tokens.test.ts` pins the palette's contrast and the "tokens only" rule below.

## Tokens

The palette lives in `app/globals.css` as `--cp-*` (the only place hex is written). shadcn's names
and `soft`, `warn`, `warn-line` are mapped onto it, and components use **only** the semantic
names (`bg-card`, `text-muted-foreground`, `border-input` ...). No raw hex, no palette-named
colours (`zinc-300`, `red-700`), and no `dark:` utilities in components.

| Palette | Light | Dark | Semantic name (Tailwind) | Use |
|---|---|---|---|---|
| bg | `#F2F5F1` | `#131916` | `background` | the page |
| surface | `#FBFCFA` | `#1A2320` | `card`, `popover` | cards, fields, dialogs, the nav |
| fg | `#1E2A27` | `#E5ECE8` | `foreground` | text |
| muted | `#5A6963` | `#99A8A1` | `muted-foreground` | help text, labels, dates |
| line | `#D8DED9` | `#2B3732` | `border` | card and divider lines (decoration) |
| field-line | `#7C8A84` | `#6B7C74` | `input` | borders of fields and buttons (must be seen) |
| accent | `#2F6B5C` | `#7FC4B0` | `primary`, `ring` | the main action, links, focus ring |
| on-accent | `#FFFFFF` | `#0E1A16` | `primary-foreground` | text on the accent |
| soft | `#E1ECE7` | `#1F322C` | `soft`, `muted`, `secondary`, `accent` (shadcn's hover surface) | hover, quiet panels, chips |
| warn | `#F6ECD2` | `#392F1E` | `warn` | warning and review background |
| warn-line | `#D6BC78` | `#7A6A3A` | `warn-line` | warning border |
| danger | `#A32A2A` | `#F0A29B` | `destructive` | errors and destructive actions |

`field-line` and `danger` were added to Sam's list on 2026-12-01 (approved): the list had no
border strong enough for a control (WCAG 1.4.11 needs 3:1) and no error colour.

### Contrast (WCAG AA), measured, none of Sam's starting values needed changing

| Pair | Light | Dark | Needs |
|---|---|---|---|
| fg on bg / surface | 13.50 / 14.41 | 14.85 / 13.40 | 4.5 |
| fg on soft / warn | 12.26 / 12.61 | 11.28 / 10.94 | 4.5 |
| muted on bg / surface | 5.26 / 5.61 | 7.19 / 6.49 | 4.5 |
| muted on soft / warn | 4.77 / 4.91 | 5.46 / 5.30 | 4.5 |
| accent on bg / surface / soft | 5.66 / 6.04 / 5.14 | 8.85 / 7.99 / 6.72 | 4.5 |
| on-accent on accent | 6.22 | 8.85 | 4.5 |
| danger on bg / surface / warn | 6.54 / 6.98 / 6.11 | 8.78 / 7.93 / 6.47 | 4.5 |
| field-line on surface / bg | 3.50 / 3.56 | 3.65 / 4.04 | 3 |
| accent as focus ring on bg | 5.66 | 8.85 | 3 |

`line` (1.24 to 1.44) and `warn-line` (1.58 and 2.47) are below 3:1 on purpose: they only draw the
edge of a card or a note. Nothing depends on them. A warning always says what it is in words.

## Themes

- Light is the default. Dark follows `prefers-color-scheme`.
- The theme button (light / dark / system, `components/ui/theme-toggle.tsx`) sets
  `data-theme="light"` or `"dark"` on `<html>`; "system" removes the attribute.
- The choice is remembered per browser in `localStorage` (key `theme`, one word, try/catch).
  Nothing is stored on the server and it has nothing to do with the account.
- No flash: one fixed inline script in `<head>` (`lib/ui/theme-script.ts`) applies the saved choice
  before the first paint. The CSP already allows `'unsafe-inline'` scripts, so `next.config.ts` is
  unchanged. If the CSP is ever tightened to nonces or hashes, add this script's nonce or sha256.
- The two dark blocks in `globals.css` (system and forced) must stay identical (tested).

## Type

- Headings: **Source Serif 4**, weight 600 (`font-heading`, applied to `h1` to `h4` globally).
- Body and small labels: **Source Sans 3** (`font-sans`). Base 16 px, line-height 1.55.
- Scale: 14 px small (`text-sm`, labels, help, chips), 16 px body (`text-base`), 18 px
  (`text-lg`), 22 px (`text-xl`, section headings), 28 px (`text-2xl`, page titles).
- Fields use 16 px so phones do not zoom in on focus.
- Both fonts come through `next/font/google`: fetched at build time and served from our own
  domain; the browser never contacts Google, and the CSP's `font-src` stays `'self'`.

## Space, shape, motion

- A card has a 1 px `border`, **no shadow**, 6 px radius, 22 px padding (`p-card`). Gaps between
  cards and inside a card are 22 px (`gap-card`). Smaller steps use Tailwind's 4 px grid.
- Radius is 6 px everywhere (`rounded-lg`). Round pills are not used.
- Page gutter 16 px at 375 px. No horizontal scroll at 375 px: stack, never table.
- Motion is rare and quiet (a pulsing dot while something runs). Under
  `prefers-reduced-motion` animations and transitions are cut to nothing.
- Keyboard focus: one rule, `:focus-visible { outline: 2px solid accent; outline-offset: 2px }`,
  for every control. Never `outline-none` without an equal replacement (tested).

## Components (`components/ui/`, one per file)

| Component | What it is |
|---|---|
| `Button` | Variants: **default** (solid accent, the one main action in a group), **secondary** (surface + `input` border; `outline` is its alias), **ghost** and **link** (quiet extras), **destructive** (danger text and border on the surface, never a filled red). 40 px high; at phone width (below 640 px) every size is at least 44 px. |
| `Card` | Surface, 1 px line, 6 px radius, 22 px padding. |
| `Field`, `fieldClass`, `textareaClass` | A label, the control, optional help and optional error. The control carries the id and `aria-describedby` (`fieldDescribedBy`). 40 px inputs, `input` border. The error is announced (`role="alert"`). |
| `Chip` | A small status label. Tones: neutral, accent, warn, danger. The words carry the meaning. |
| `Note` | A boxed message. Tones: info, review (accent edge), warn (amber), danger. Give it a title or say the meaning in text; the colour is never the only signal. |
| `WorkingState` | A polite live region with a quiet pulsing dot. No progress bar. |
| `ThemeToggle` | One cycling button, text "Theme: system / light / dark" (its visible text is its name). |

| `Dialog` | The one shared modal: a native `<dialog>` opened with `showModal()` (focus held inside, page behind inert). Esc calls `onDismiss`; the safe button (`initialFocus`) has the focus on open. Content exists only while open. |
| `ConfirmDialog`, `useConfirm` | A question with Cancel (first, focused, and what Esc does) and one confirm button (destructive variant for a destructive question, the main button otherwise). `useConfirm(CONFIRM.x)` gives a call site `ask(run)`, `close()` and the `dialog` to render. The words live in `lib/ui/confirm-messages.ts`. |

The older native dialogs in `components/reports/` (thin notes, finalize-blocked, download-unsaved) move onto `Dialog` with the report page's restyle.

## Do

- Use the semantic names. Add a new colour to the palette and to the contrast test first.
- One main (primary) button per group. Everything else is secondary or quieter.
- Put the meaning in words; use colour only to support it.
- Build at 375 px first, then widen. Test with the keyboard and in both themes.
- Keep every sentence as the practice owner has it; restyling never rewords.

## Don't

- No raw hex, no `zinc-`, `red-` and the like, no `dark:` in components.
- No shadows, gradients, or filled red buttons.
- No colour-only status, no hover-only information, no `outline-none` without a replacement ring.
- No new font, and no request to a font or CDN host at runtime.
- Do not restyle and change behaviour in the same PR.

See `design/README.md` for provenance rules and `design/PALETTES.md` for the older palette notes.
