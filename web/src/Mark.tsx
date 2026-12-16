/** Haulcheck brand mark: yellow square with a navy check, then the word. */
export default function Mark({ href, solo }: { href?: string; solo?: boolean }) {
  const inner = (
    <>
      <i aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l4 4L19 6" /></svg>
      </i>
      Haulcheck
    </>
  );
  const cls = solo ? "mark mark-solo" : "mark";
  return href ? <a className={cls} href={href}>{inner}</a> : <div className={cls}>{inner}</div>;
}
