// Error boundary for lazy chunks: a stale deploy can leave an open
// tab pointing at chunk hashes that no longer exist. Without this,
// the failed import white-screens the whole app; with it, only the
// affected panel shows a reload prompt.
import { Component, type ReactNode } from "react";

export class LazyBoundary extends Component<
  { children: ReactNode; label?: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="px-5 py-8 text-center">
        <p className="text-sm text-[var(--dim)]">
          {this.props.label ?? "This section"} could not load. A newer
          version may have been published since this tab opened.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 inline-flex min-h-11 items-center rounded-full border border-[var(--border-strong)] px-5 text-sm font-medium"
        >
          Reload
        </button>
      </div>
    );
  }
}
