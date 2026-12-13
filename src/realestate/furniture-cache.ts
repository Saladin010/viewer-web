import type { AppBase } from 'playcanvas';
import { Asset } from 'playcanvas';

import { disposeAssetOnce, extractFilename } from './glb-utils';
import { isSignedModelUrlExpired } from './loader';

export interface CachedFurnitureEntry {
    assetId: string;
    asset: Asset | null;
    refCount: number;
    inFlight: Promise<Asset> | null;
    internalAbort: AbortController | null;
}

export type FurnitureAssetLoaderFn = (assetId: string, url: string, signal?: AbortSignal) => Promise<Asset>;
export type FurnitureUrlRenewerFn = (assetId: string) => Promise<string | null>;

export interface FurnitureAssetCacheOptions {
    app: AppBase;
    renewUrl?: FurnitureUrlRenewerFn;
    loadAsset?: FurnitureAssetLoaderFn;
    disposeAsset?: (app: AppBase, asset: Asset) => void;
}

const createAbortError = (message = 'Furniture asset load aborted'): Error => {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
};

const is403OrExpiredUrlError = (err: unknown, url: string): boolean => {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/\b403\b|forbidden|expired/i.test(msg)) {
        return true;
    }
    return isSignedModelUrlExpired(url);
};

const defaultLoadAsset = (app: AppBase, assetId: string, url: string, signal?: AbortSignal): Promise<Asset> => {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }

    const rawName = extractFilename(url, `${assetId}.glb`);
    const assetName = rawName.toLowerCase().endsWith('.glb') ? rawName : `${rawName}.glb`;
    const asset = new Asset(assetName, 'container', { url, filename: assetName });

    return new Promise<Asset>((resolve, reject) => {
        let settled = false;

        const onAbort = () => {
            if (settled) return;
            settled = true;
            disposeAssetOnce(app, asset);
            reject(createAbortError());
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        asset.once('load', () => {
            signal?.removeEventListener('abort', onAbort);
            if (settled) {
                disposeAssetOnce(app, asset);
                return;
            }
            settled = true;
            resolve(asset);
        });

        asset.once('error', (err) => {
            signal?.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            disposeAssetOnce(app, asset);
            reject(typeof err === 'string' ? new Error(err) : new Error(String(err ?? 'Failed to load furniture GLB')));
        });

        app.assets.add(asset);
        app.assets.load(asset);
    });
};

/**
 * Reference-counted shared GPU Asset Cache (`DSA-CRIT-03`) keyed by `furnitureAssetId`.
 * Supports shared `inFlight` coalescing, `AbortController` cancellation, immediate GPU
 * disposal when evicted (`refCount <= 0`) while `inFlight`, `.catch` cleanup so failed
 * loads do not poison the cache, and a single `403` URL renewal retry.
 */
export class FurnitureAssetCache {
    private app: AppBase;
    private renewUrl?: FurnitureUrlRenewerFn;
    private loadAsset: FurnitureAssetLoaderFn;
    private disposeAssetFn: (app: AppBase, asset: Asset) => void;
    private entries = new Map<string, CachedFurnitureEntry>();

    constructor(options: FurnitureAssetCacheOptions) {
        this.app = options.app;
        this.renewUrl = options.renewUrl;
        this.loadAsset =
            options.loadAsset ?? ((assetId, url, signal) => defaultLoadAsset(this.app, assetId, url, signal));
        this.disposeAssetFn = options.disposeAsset ?? ((app, asset) => disposeAssetOnce(app, asset));
    }

    get size(): number {
        return this.entries.size;
    }

    has(assetId: string): boolean {
        return this.entries.has(assetId);
    }

    getRefCount(assetId: string): number {
        return this.entries.get(assetId)?.refCount ?? 0;
    }

    getEntry(assetId: string): Readonly<CachedFurnitureEntry> | undefined {
        return this.entries.get(assetId);
    }

    private disposeAndDelete(entry: CachedFurnitureEntry): void {
        entry.internalAbort?.abort();
        entry.internalAbort = null;
        if (entry.asset) {
            this.disposeAssetFn(this.app, entry.asset);
            entry.asset = null;
        }
        if (this.entries.get(entry.assetId) === entry) {
            this.entries.delete(entry.assetId);
        }
    }

    private async loadWithSingle403Retry(
        assetId: string,
        initialUrl: string,
        entry: CachedFurnitureEntry,
        signal: AbortSignal
    ): Promise<Asset> {
        let targetUrl = initialUrl;
        if (isSignedModelUrlExpired(targetUrl) && this.renewUrl) {
            const refreshed = await this.renewUrl(assetId);
            if (refreshed) {
                targetUrl = refreshed;
            }
        }

        try {
            return await this.loadAsset(assetId, targetUrl, signal);
        } catch (err) {
            if (signal.aborted || entry.refCount <= 0 || !this.renewUrl || !is403OrExpiredUrlError(err, targetUrl)) {
                throw err;
            }
            const freshUrl = await this.renewUrl(assetId);
            if (!freshUrl || signal.aborted || entry.refCount <= 0) {
                throw err;
            }
            return await this.loadAsset(assetId, freshUrl, signal);
        }
    }

    acquire(assetId: string, url: string, signal?: AbortSignal): Promise<Asset> {
        if (signal?.aborted) {
            return Promise.reject(createAbortError());
        }

        let entry = this.entries.get(assetId);
        if (entry && entry.asset) {
            entry.refCount++;
            return Promise.resolve(entry.asset);
        }

        if (!entry) {
            entry = {
                assetId,
                asset: null,
                refCount: 0,
                inFlight: null,
                internalAbort: null
            };
            this.entries.set(assetId, entry);
        }

        entry.refCount++;
        const currentEntry = entry;

        if (!currentEntry.inFlight) {
            const internalAbort = new AbortController();
            currentEntry.internalAbort = internalAbort;
            currentEntry.inFlight = this.loadWithSingle403Retry(assetId, url, currentEntry, internalAbort.signal)
                .then((loadedAsset) => {
                    currentEntry.inFlight = null;
                    currentEntry.internalAbort = null;
                    if (currentEntry.refCount <= 0 || this.entries.get(assetId) !== currentEntry) {
                        this.disposeAssetFn(this.app, loadedAsset);
                        if (this.entries.get(assetId) === currentEntry) {
                            this.entries.delete(assetId);
                        }
                        throw createAbortError('Furniture asset evicted while in flight');
                    }
                    currentEntry.asset = loadedAsset;
                    return loadedAsset;
                })
                .catch((err) => {
                    currentEntry.inFlight = null;
                    currentEntry.internalAbort = null;
                    if (this.entries.get(assetId) === currentEntry && !currentEntry.asset) {
                        this.entries.delete(assetId);
                    }
                    throw err;
                });
        }

        const sharedPromise = currentEntry.inFlight;
        if (!signal) {
            return sharedPromise.catch((err) => {
                if (this.entries.get(assetId) === currentEntry) {
                    currentEntry.refCount = Math.max(0, currentEntry.refCount - 1);
                    if (currentEntry.refCount <= 0 && !currentEntry.inFlight) {
                        this.disposeAndDelete(currentEntry);
                    }
                }
                throw err;
            });
        }

        return new Promise<Asset>((resolve, reject) => {
            let callerSettled = false;

            const onAbort = () => {
                if (callerSettled) return;
                callerSettled = true;
                if (this.entries.get(assetId) === currentEntry) {
                    currentEntry.refCount = Math.max(0, currentEntry.refCount - 1);
                    if (currentEntry.refCount <= 0) {
                        currentEntry.internalAbort?.abort();
                        if (currentEntry.asset) {
                            this.disposeAndDelete(currentEntry);
                        }
                    }
                }
                reject(createAbortError());
            };

            signal.addEventListener('abort', onAbort, { once: true });

            sharedPromise.then(
                (asset) => {
                    signal.removeEventListener('abort', onAbort);
                    if (callerSettled) return;
                    callerSettled = true;
                    if (signal.aborted || currentEntry.refCount <= 0 || this.entries.get(assetId) !== currentEntry) {
                        if (this.entries.get(assetId) === currentEntry) {
                            currentEntry.refCount = Math.max(0, currentEntry.refCount - 1);
                            if (currentEntry.refCount <= 0) {
                                this.disposeAndDelete(currentEntry);
                            }
                        }
                        reject(createAbortError());
                        return;
                    }
                    resolve(asset);
                },
                (err) => {
                    signal.removeEventListener('abort', onAbort);
                    if (callerSettled) return;
                    callerSettled = true;
                    if (this.entries.get(assetId) === currentEntry) {
                        currentEntry.refCount = Math.max(0, currentEntry.refCount - 1);
                        if (currentEntry.refCount <= 0 && !currentEntry.inFlight) {
                            this.disposeAndDelete(currentEntry);
                        }
                    }
                    reject(err);
                }
            );
        });
    }

    release(assetId: string): void {
        const entry = this.entries.get(assetId);
        if (!entry) return;
        entry.refCount = Math.max(0, entry.refCount - 1);
        if (entry.refCount <= 0) {
            if (entry.asset) {
                this.disposeAndDelete(entry);
            } else {
                entry.internalAbort?.abort();
            }
            // If entry.inFlight is still running and resolves synchronously/before abort,
            // leaving refCount = 0 ensures its resolution handler disposes the GPU asset immediately.
        }
    }

    disposeAll(): void {
        for (const entry of this.entries.values()) {
            entry.refCount = 0;
            entry.internalAbort?.abort();
            entry.internalAbort = null;
            if (entry.asset) {
                this.disposeAssetFn(this.app, entry.asset);
                entry.asset = null;
            }
        }
        this.entries.clear();
    }
}
