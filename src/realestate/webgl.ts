export function checkWebGL2Support(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return true;
    }
    try {
        const testCanvas = document.createElement('canvas');
        const gl = testCanvas.getContext('webgl2');
        return Boolean(gl);
    } catch {
        return false;
    }
}

export const RELOAD_EMPTY_QUERY_PARAM = 'furnished';

export function shouldStartEmptyFromUrl(rawUrl?: string | URL): boolean {
    try {
        const url =
            rawUrl instanceof URL
                ? rawUrl
                : new URL(rawUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost'));
        const furnished = url.searchParams.get(RELOAD_EMPTY_QUERY_PARAM);
        const empty = url.searchParams.get('empty');
        return furnished === '0' || furnished === 'false' || empty === '1' || empty === 'true';
    } catch {
        return false;
    }
}

export function buildReloadEmptyUrl(rawUrl?: string | URL): string {
    const url =
        rawUrl instanceof URL
            ? new URL(rawUrl.href)
            : new URL(rawUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost'));
    url.searchParams.set(RELOAD_EMPTY_QUERY_PARAM, '0');
    return url.href;
}

export function attachContextLossListeners(
    canvas: HTMLCanvasElement,
    onContextLost: (event: Event) => void,
    onContextRestored?: (event: Event) => void,
    onAbortPendingAssets?: () => void
): () => void {
    let cleanedUp = false;

    const handleLost = (e: Event) => {
        console.warn('[RealEstate3D] WebGL context lost! Triggering fallback mode...');
        e.preventDefault();
        try {
            onAbortPendingAssets?.();
        } catch {
            // ignore asset-abort errors during context loss
        }
        onContextLost(e);
    };

    const handleRestored = (e: Event) => {
        console.log('[RealEstate3D] WebGL context restored.');
        if (onContextRestored) {
            onContextRestored(e);
        }
    };

    canvas.addEventListener('webglcontextlost', handleLost, false);
    if (onContextRestored) {
        canvas.addEventListener('webglcontextrestored', handleRestored, false);
    }

    return () => {
        if (cleanedUp) return;
        cleanedUp = true;
        canvas.removeEventListener('webglcontextlost', handleLost, false);
        if (onContextRestored) {
            canvas.removeEventListener('webglcontextrestored', handleRestored, false);
        }
    };
}
