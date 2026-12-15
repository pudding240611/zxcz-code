import { useComposerDraftStore } from "../src/composerDraftStore";

export function isolateComposerDrafts(): Disposable {
  const reset = () => {
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    // Clear only the draft store, including its deferred writes.
    useComposerDraftStore.persist.clearStorage();
  };
  reset();
  return { [Symbol.dispose]: reset };
}
