import { appLocalDataDir, join } from "@tauri-apps/api/path";
import { LazyStore, type StoreOptions } from "@tauri-apps/plugin-store";

/** A call that has not answered by then stops holding up the next ones. */
const STUCK_MS = 15_000;

// No onChange: plugin-store delivers the changes of every store to such a
// listener, in every window that holds one (see PREFS_CHANGED_EVENT in
// settings/store). Announce a write with a Tauri event of its own instead.
export class LocalLazyStore {
  private storePromise: Promise<LazyStore> | null = null;
  /**
   * The calls on this file run one at a time, in the order they were made.
   * Tauri runs plugin-store's commands at the same time, so two quick writes
   * of one key could land in either order and leave the older value (round
   * 179: seven deletes in a row kept the list after the first).
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filename: string,
    private readonly options?: StoreOptions,
  ) {}

  private store(): Promise<LazyStore> {
    this.storePromise ??= appLocalDataDir()
      .then((root) => join(root, this.filename))
      .then((path) => new LazyStore(path, this.options));
    return this.storePromise;
  }

  private inOrder<T>(call: (store: LazyStore) => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const previous = Promise.race([
      this.queue,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STUCK_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    const result = previous.then(() => this.store()).then(call);
    this.queue = result.catch(() => {});
    return result;
  }

  set(key: string, value: unknown): Promise<void> {
    return this.inOrder((store) => store.set(key, value));
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.inOrder((store) => store.get<T>(key));
  }

  delete(key: string): Promise<boolean> {
    return this.inOrder((store) => store.delete(key));
  }

  entries<T = unknown>(): Promise<Array<[string, T]>> {
    return this.inOrder((store) => store.entries<T>());
  }

  save(): Promise<void> {
    return this.inOrder((store) => store.save());
  }
}
