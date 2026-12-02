// The list of sections with changes that are not saved, with the sentence before it. Shared by
// the leave dialog (unsaved-guard.tsx), the Finalize dialog, the Generate dialog and the Download dialog,
// so they show the same thing. Titles only: a section's text never reaches here. The sentence says what
// it is; the danger colour only supports it.
export function UnsavedList({ intro, titles }: { intro: string; titles: readonly string[] }) {
  return (
    <>
      <p>{intro}</p>
      <ul className="list-inside list-disc text-destructive">
        {titles.map((title, i) => (
          <li key={i}>{title}</li>
        ))}
      </ul>
    </>
  );
}
