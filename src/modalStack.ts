// Shared modal stack (reaudit 5). The creator passport opens over
// the launch detail sheet; without coordination one Escape closed
// both, both Tab traps ran, and scroll-lock restore order could
// leave the page locked. Only the top modal handles keys, and body
// overflow is reference-counted across stacked modals.

const stack: string[] = [];
let savedOverflow: string | null = null;

export function acquireModal(id: string): () => void {
  // Every acquisition counts (reaudit 16): same-id modals (two
  // "sign-in" mounts) previously shared one registration, so the
  // first release restored scroll under the second.
  stack.push(id);
  if (savedOverflow === null) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const i = stack.lastIndexOf(id);
    if (i >= 0) stack.splice(i, 1);
    if (stack.length === 0 && savedOverflow !== null) {
      document.body.style.overflow = savedOverflow;
      savedOverflow = null;
    }
  };
}

export function isTopModal(id: string): boolean {
  return stack.length === 0 || stack[stack.length - 1] === id;
}
