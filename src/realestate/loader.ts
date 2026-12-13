import type {
    AssemblyMode,
    CameraPoseDto,
    CropBoundsDto,
    HotspotDto,
    ListingStatus,
    PropertyBrandingDto,
    PropertyPublicShareDto,
    RealEstateBootstrapResult,
    RoomTransformDto,
    SceneConfigurationDto,
    SceneItemDto,
    SceneModelDto,
    StagedFurnitureDimensionsDto,
    StagedFurnitureDto
} from './types';

type RawJson = Record<string, unknown>;

const asRecord = (val: unknown): RawJson | null =>
    val && typeof val === 'object' && !Array.isArray(val) ? (val as RawJson) : null;

const asString = (val: unknown): string => (typeof val === 'string' ? val : '');

function inferModelFormat(url: string): string {
    const clean = (url || '').split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith('.glb')) return 'glb';
    if (clean.endsWith('.ply')) return 'ply';
    return 'sog';
}

export function normalizeCropBounds(rawBounds: unknown): CropBoundsDto | undefined {
    if (!rawBounds) return undefined;
    if (Array.isArray(rawBounds) && rawBounds.length === 6 && rawBounds.every((n) => Number.isFinite(Number(n)))) {
        const nums = rawBounds.map(Number);
        return {
            min: [nums[0], nums[2], nums[4]],
            max: [nums[1], nums[3], nums[5]]
        };
    }
    const obj = asRecord(rawBounds);
    if (obj && Array.isArray(obj.min) && Array.isArray(obj.max) && obj.min.length >= 3 && obj.max.length >= 3) {
        return {
            min: obj.min.slice(0, 3).map(Number),
            max: obj.max.slice(0, 3).map(Number)
        };
    }
    return undefined;
}

export function normalizeCameraPose(rawPose: unknown): CameraPoseDto | undefined {
    const obj = asRecord(rawPose);
    if (!obj || !Array.isArray(obj.position) || obj.position.length < 3) {
        return undefined;
    }
    const targetArr =
        Array.isArray(obj.lookAt) && obj.lookAt.length >= 3
            ? obj.lookAt
            : Array.isArray(obj.target) && obj.target.length >= 3
              ? obj.target
              : null;
    if (!targetArr) return undefined;

    const position = obj.position.slice(0, 3).map(Number);
    const lookAt = targetArr.slice(0, 3).map(Number);
    const result: CameraPoseDto = {
        position,
        lookAt
    };
    if (typeof obj.fov === 'number' && Number.isFinite(obj.fov)) {
        result.fov = obj.fov;
    }
    return result;
}

export function normalizeRoomTransform(rawTransform: unknown): RoomTransformDto | undefined {
    const obj = asRecord(rawTransform);
    if (!obj) return undefined;
    const pos =
        Array.isArray(obj.position) && obj.position.length >= 3
            ? obj.position.slice(0, 3).map((n) => Number(n) || 0)
            : [0, 0, 0];
    const rot =
        Array.isArray(obj.rotationEulerDeg) && obj.rotationEulerDeg.length >= 3
            ? obj.rotationEulerDeg.slice(0, 3).map((n) => Number(n) || 0)
            : [0, 0, 0];
    const rawScale = Array.isArray(obj.scale) ? Number(obj.scale[0]) : Number(obj.scale);
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;

    let scaleAxes: [number, number, number] | undefined;
    if (Array.isArray(obj.scaleAxes) && obj.scaleAxes.length === 3) {
        const parsedAxes = obj.scaleAxes.map((n) => Number(n));
        if (parsedAxes.every((n) => Number.isFinite(n) && n > 0)) {
            scaleAxes = [
                Math.max(0.01, Math.min(100, parsedAxes[0])),
                Math.max(0.01, Math.min(100, parsedAxes[1])),
                Math.max(0.01, Math.min(100, parsedAxes[2]))
            ];
        }
    }

    return {
        position: [pos[0], pos[1], pos[2]],
        rotationEulerDeg: [rot[0], rot[1], rot[2]],
        scale,
        ...(scaleAxes ? { scaleAxes } : {})
    };
}

function normalizeHotspotEntry(rawHs: unknown): HotspotDto {
    const hs = asRecord(rawHs) ?? {};
    const targetInstanceId = asString(hs.targetInstanceId);
    const targetKey = targetInstanceId || asString(hs.targetSceneId) || asString(hs.targetRoomId);
    const targetPose = normalizeCameraPose(hs.targetPose);
    return {
        id: asString(hs.id) || `hs_${Math.random().toString(36).slice(2, 8)}`,
        label: asString(hs.label) || asString(hs.title) || 'انتقال',
        position: Array.isArray(hs.position) ? hs.position.slice(0, 3).map(Number) : [0, 1.5, 0],
        targetSceneId: targetKey,
        ...(targetInstanceId ? { targetInstanceId } : {}),
        ...(targetPose ? { targetPose } : {})
    };
}

export function normalizeRoomsToScenes(rawRooms: unknown[]): SceneModelDto[] {
    if (!Array.isArray(rawRooms)) return [];
    return rawRooms
        .map((r) => asRecord(r))
        .filter((r): r is RawJson => Boolean(r && (r.signedModelUrl || r.modelUrl) && r.visible !== false))
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0))
        .map((r) => {
            const url = asString(r.signedModelUrl) || asString(r.modelUrl);
            const instanceId = asString(r.instanceId);
            const roomId = asString(r.roomId);
            const key = instanceId || asString(r.sceneId) || roomId;
            const rawDisplayLabel = asString(r.displayLabel);
            const displayLabel = rawDisplayLabel || asString(r.label) || asString(r.roomLabel) || roomId || 'غرفة';
            const transform = normalizeRoomTransform(r.transform);
            const cropBounds = normalizeCropBounds(r.cropBounds);
            const spawnPose = normalizeCameraPose(r.spawnPose ?? r.defaultSpawnPose);
            const hotspots = Array.isArray(r.hotspots) ? r.hotspots.map(normalizeHotspotEntry) : undefined;
            const sourceScanId = asString(r.sourceScanId);
            const sizeBytes = r.sizeBytes ?? r.outputSizeBytes;

            return {
                sceneId: key,
                ...(instanceId ? { instanceId } : {}),
                ...(sourceScanId ? { sourceScanId } : {}),
                ...(roomId ? { roomId } : {}),
                label: displayLabel,
                ...(rawDisplayLabel ? { displayLabel: rawDisplayLabel } : {}),
                signedModelUrl: url,
                format: asString(r.format) || inferModelFormat(url),
                sizeBytes: typeof sizeBytes === 'number' ? sizeBytes : undefined,
                ...(typeof r.gaussianCount === 'number' ? { gaussianCount: r.gaussianCount } : {}),
                ...(transform ? { transform } : {}),
                ...(cropBounds ? { cropBounds } : {}),
                ...(spawnPose ? { spawnPose } : {}),
                ...(hotspots ? { hotspots } : {}),
                ...(r.visible !== undefined ? { visible: Boolean(r.visible) } : {})
            };
        });
}

export function normalizeSceneConfig(
    rawConfigInput: unknown,
    fallbackScenes: SceneModelDto[],
    defaultInstanceId?: string | null,
    eyeHeightMeters?: number | null
): SceneConfigurationDto {
    const rawConfig = asRecord(rawConfigInput);
    const fallbackByKey = new Map<string, SceneModelDto>();
    for (const s of fallbackScenes) {
        fallbackByKey.set(s.instanceId || s.sceneId, s);
    }

    const rawItems = Array.isArray(rawConfig?.scenes) ? rawConfig.scenes : [];
    let scenes: SceneItemDto[];

    if (rawItems.length > 0) {
        scenes = rawItems.map((rawItem) => {
            const item = asRecord(rawItem) ?? {};
            const sceneId = asString(item.instanceId) || asString(item.sceneId) || asString(item.roomId);
            const modelFallback = fallbackByKey.get(sceneId);
            const rawDisplayLabel = asString(item.displayLabel);
            const label =
                rawDisplayLabel || asString(item.label) || asString(item.roomLabel) || modelFallback?.label || sceneId;

            let defaultSpawnPose: CameraPoseDto | undefined =
                normalizeCameraPose(item.spawnPose ?? item.defaultSpawnPose) ?? modelFallback?.spawnPose;
            if (!defaultSpawnPose && Array.isArray(item.cameraPosition) && item.cameraPosition.length >= 3) {
                defaultSpawnPose = {
                    position: item.cameraPosition.slice(0, 3).map(Number),
                    lookAt:
                        Array.isArray(item.cameraTarget) && item.cameraTarget.length >= 3
                            ? item.cameraTarget.slice(0, 3).map(Number)
                            : [0, Number(item.cameraPosition[1]) || 1.6, 0]
                };
            }

            let cropBounds: CropBoundsDto | undefined =
                normalizeCropBounds(item.cropBounds) ?? modelFallback?.cropBounds;
            let floorEulerDeg: number[] | undefined = Array.isArray(item.floorEulerDeg)
                ? item.floorEulerDeg.map(Number)
                : undefined;
            let hotspots: HotspotDto[] = modelFallback?.hotspots ? [...modelFallback.hotspots] : [];

            if (Array.isArray(item.hotspots)) {
                hotspots = item.hotspots.map(normalizeHotspotEntry);
            } else {
                const hsObj = asRecord(item.hotspots);
                if (hsObj) {
                    if (!cropBounds && Array.isArray(hsObj.cropBounds) && hsObj.cropBounds.length === 6) {
                        cropBounds = normalizeCropBounds(hsObj.cropBounds);
                    }
                    if (!floorEulerDeg && typeof hsObj.floorTiltDegrees === 'number' && hsObj.floorTiltDegrees !== 0) {
                        floorEulerDeg = [hsObj.floorTiltDegrees, 0, 0];
                    }
                    if (Array.isArray(hsObj.links)) {
                        hotspots = hsObj.links.map(normalizeHotspotEntry);
                    }
                }
            }

            const transform = normalizeRoomTransform(item.transform) ?? modelFallback?.transform;
            const itemInstanceId = asString(item.instanceId) || modelFallback?.instanceId;
            const itemSourceScanId = asString(item.sourceScanId) || modelFallback?.sourceScanId;
            const itemDisplayLabel = rawDisplayLabel || modelFallback?.displayLabel;

            return {
                sceneId,
                ...(itemInstanceId ? { instanceId: itemInstanceId } : {}),
                ...(itemSourceScanId ? { sourceScanId: itemSourceScanId } : {}),
                label,
                ...(itemDisplayLabel ? { displayLabel: itemDisplayLabel } : {}),
                scaleFactor: typeof item.scaleFactor === 'number' ? item.scaleFactor : undefined,
                floorEulerDeg,
                ...(transform ? { transform } : {}),
                cropBounds,
                defaultSpawnPose,
                ...(defaultSpawnPose ? { spawnPose: defaultSpawnPose } : {}),
                hotspots
            };
        });
    } else {
        // Synthesize SceneItemDto list from MultiRoom PublicRoomDto / AssembledRoomDto
        scenes = fallbackScenes.map((model) => ({
            sceneId: model.instanceId || model.sceneId,
            ...(model.instanceId ? { instanceId: model.instanceId } : {}),
            ...(model.sourceScanId ? { sourceScanId: model.sourceScanId } : {}),
            label: model.displayLabel || model.label,
            ...(model.displayLabel ? { displayLabel: model.displayLabel } : {}),
            ...(model.transform ? { transform: model.transform } : {}),
            ...(model.cropBounds ? { cropBounds: model.cropBounds } : {}),
            ...(model.spawnPose ? { defaultSpawnPose: model.spawnPose, spawnPose: model.spawnPose } : {}),
            hotspots: model.hotspots ?? []
        }));
    }

    const expectedVersion = rawConfig?.expectedVersion ?? rawConfig?.version;
    const rawEyeHeight = eyeHeightMeters ?? rawConfig?.eyeHeightMeters;

    return {
        expectedVersion: typeof expectedVersion === 'number' ? expectedVersion : undefined,
        defaultSceneId:
            defaultInstanceId ||
            asString(rawConfig?.defaultInstanceId) ||
            asString(rawConfig?.defaultSceneId) ||
            fallbackScenes[0]?.instanceId ||
            fallbackScenes[0]?.sceneId ||
            '',
        eyeHeightMeters: typeof rawEyeHeight === 'number' ? rawEyeHeight : 1.6,
        scenes
    };
}

export function buildPropertyIndexMaps(property: PropertyPublicShareDto): {
    scenesByKey: Map<string, SceneModelDto>;
    sceneItemsByKey: Map<string, SceneItemDto>;
} {
    const scenesByKey = new Map<string, SceneModelDto>();
    for (const model of property.scenes || []) {
        const key = model.instanceId || model.sceneId;
        if (key) scenesByKey.set(key, model);
        if (model.sceneId && model.sceneId !== key && !scenesByKey.has(model.sceneId)) {
            scenesByKey.set(model.sceneId, model);
        }
    }

    const sceneItemsByKey = new Map<string, SceneItemDto>();
    for (const item of property.sceneConfig?.scenes || []) {
        const key = item.instanceId || item.sceneId;
        if (key) sceneItemsByKey.set(key, item);
        if (item.sceneId && item.sceneId !== key && !sceneItemsByKey.has(item.sceneId)) {
            sceneItemsByKey.set(item.sceneId, item);
        }
    }

    return { scenesByKey, sceneItemsByKey };
}

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export function normalizeListingStatus(rawStatus: unknown): ListingStatus {
    if (rawStatus === 'Reserved' || rawStatus === 'Sold' || rawStatus === 'Rented' || rawStatus === 'Available') {
        return rawStatus;
    }
    if (rawStatus === 'Active') {
        return 'Available';
    }
    return 'Available';
}

export function normalizeBranding(rawBranding: unknown, fallbackDisplayName = ''): PropertyBrandingDto | null {
    const obj = asRecord(rawBranding);
    if (!obj) {
        return fallbackDisplayName
            ? {
                  displayName: fallbackDisplayName,
                  logoUrl: null,
                  primaryColor: null,
                  accentColor: null,
                  whatsAppNumber: null
              }
            : null;
    }

    const displayName = asString(obj.displayName).trim() || fallbackDisplayName;
    const rawLogo = typeof obj.logoUrl === 'string' ? obj.logoUrl.trim() : '';
    const rawPrimary = typeof obj.primaryColor === 'string' ? obj.primaryColor.trim() : '';
    const rawAccent = typeof obj.accentColor === 'string' ? obj.accentColor.trim() : '';
    const rawWhatsApp = typeof obj.whatsAppNumber === 'string' ? obj.whatsAppNumber.trim() : '';

    return {
        displayName,
        logoUrl: rawLogo || null,
        primaryColor: HEX_COLOR_RE.test(rawPrimary) ? rawPrimary : null,
        accentColor: HEX_COLOR_RE.test(rawAccent) ? rawAccent : null,
        whatsAppNumber: rawWhatsApp || null
    };
}

function normalizeFurnitureDimensions(rawDims: unknown): StagedFurnitureDimensionsDto | null {
    const obj = asRecord(rawDims);
    if (!obj) return null;
    const w = Number(obj.width ?? obj.widthMeters);
    const d = Number(obj.depth ?? obj.depthMeters);
    const h = Number(obj.height ?? obj.heightMeters);
    if (!Number.isFinite(w) || !Number.isFinite(d) || !Number.isFinite(h) || w <= 0 || d <= 0 || h <= 0) {
        return null;
    }
    return {
        width: w,
        depth: d,
        height: h
    };
}

export function normalizeStagedFurniture(rawItems: unknown): StagedFurnitureDto[] {
    if (!Array.isArray(rawItems)) return [];
    const normalized: StagedFurnitureDto[] = [];
    for (const rawItem of rawItems) {
        const obj = asRecord(rawItem);
        if (!obj) continue;
        const instanceId = asString(obj.instanceId).trim();
        const furnitureAssetId = asString(obj.furnitureAssetId).trim();
        const roomInstanceId = asString(obj.roomInstanceId).trim();
        const signedModelUrl = asString(obj.signedModelUrl).trim() || asString(obj.modelUrl).trim();
        if (!instanceId || !furnitureAssetId || !roomInstanceId || !signedModelUrl) continue;

        const transform = normalizeRoomTransform(obj.transform) ?? {
            position: [0, 0, 0],
            rotationEulerDeg: [0, 0, 0],
            scale: 1
        };
        const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : null;
        const dimensionsMeters = normalizeFurnitureDimensions(obj.dimensionsMeters);

        normalized.push({
            instanceId,
            furnitureAssetId,
            roomInstanceId,
            transform,
            ...(label !== null ? { label } : {}),
            ...(dimensionsMeters !== null ? { dimensionsMeters } : {}),
            signedModelUrl
        });
    }
    return normalized;
}

export function groupStagedFurnitureByRoom(items: readonly StagedFurnitureDto[]): Map<string, StagedFurnitureDto[]> {
    const grouped = new Map<string, StagedFurnitureDto[]>();
    for (const item of items) {
        let bucket = grouped.get(item.roomInstanceId);
        if (!bucket) {
            bucket = [];
            grouped.set(item.roomInstanceId, bucket);
        }
        bucket.push(item);
    }
    return grouped;
}

function resolveAssemblyMode(rawMode: unknown, scenes: SceneModelDto[]): AssemblyMode {
    if (rawMode === 'MultiRoom' || rawMode === 'SingleScan') {
        return rawMode;
    }
    return scenes.some((s) => Boolean(s.instanceId || s.transform)) ? 'MultiRoom' : 'SingleScan';
}

export function normalizePropertyPayload(rawInput: unknown): PropertyPublicShareDto {
    const raw = asRecord(rawInput) ?? {};
    const rawScenes =
        Array.isArray(raw.scenes) && raw.scenes.length > 0 ? raw.scenes : Array.isArray(raw.rooms) ? raw.rooms : [];
    const scenes = normalizeRoomsToScenes(rawScenes);

    const defaultInstanceId = typeof raw.defaultInstanceId === 'string' ? raw.defaultInstanceId : null;
    const eyeHeightMeters = typeof raw.eyeHeightMeters === 'number' ? raw.eyeHeightMeters : null;

    const sceneConfig = normalizeSceneConfig(raw.sceneConfig, scenes, defaultInstanceId, eyeHeightMeters);
    const assemblyMode = resolveAssemblyMode(raw.assemblyMode, scenes);
    const listingStatus = normalizeListingStatus(raw.listingStatus);
    const branding = normalizeBranding(raw.branding, asString(raw.officeContactName));
    const stagedFurniture = normalizeStagedFurniture(raw.stagedFurniture);
    const stagedFurnitureByRoom = groupStagedFurnitureByRoom(stagedFurniture);

    const data: PropertyPublicShareDto = {
        ...(raw as unknown as PropertyPublicShareDto),
        assemblyMode,
        defaultInstanceId: defaultInstanceId ?? sceneConfig.defaultSceneId ?? null,
        eyeHeightMeters: eyeHeightMeters ?? sceneConfig.eyeHeightMeters ?? 1.6,
        listingStatus,
        branding,
        stagedFurniture,
        stagedFurnitureByRoom,
        scenes,
        sceneConfig
    };

    const { scenesByKey, sceneItemsByKey } = buildPropertyIndexMaps(data);
    data.scenesByKey = scenesByKey;
    data.sceneItemsByKey = sceneItemsByKey;

    return data;
}

const approvedApi = 'https://orcaz.runasp.net';
const dashboardOrigin = 'https://dashboard-angular-4gb.pages.dev';

function deploymentApi(): string {
    const value =
        typeof window !== 'undefined' && (window as Window & { REALESTATE3D_API_BASE?: string }).REALESTATE3D_API_BASE;
    if (typeof value === 'string') {
        try {
            const parsed = new URL(value);
            if (parsed.protocol === 'https:' && (value === parsed.origin || value === parsed.origin + '/')) {
                return parsed.origin;
            }
        } catch {
            return approvedApi;
        }
    }
    return approvedApi;
}

export function resolveApiBaseUrl(url: URL): string {
    const requested = url.searchParams.get('apiBaseUrl') || url.searchParams.get('api');
    return requested === approvedApi ? approvedApi : deploymentApi();
}

function apiUrl(base: string, path: string): string {
    const url = new URL(path, base);
    if (
        (base !== approvedApi && base !== deploymentApi()) ||
        url.origin !== base ||
        !url.pathname.startsWith('/api/v1/')
    )
        throw new Error('Invalid API destination');
    return url.href;
}

export function extractShareToken(url: URL): string | null {
    const pathMatch = url.pathname.match(/\/(?:v|share)\/([a-zA-Z0-9_-]+)/);
    if (pathMatch && pathMatch[1]) {
        return pathMatch[1];
    }

    return url.searchParams.get('token') || url.searchParams.get('shareToken') || null;
}

export function extractPreviewScanId(url: URL): string | null {
    return url.searchParams.get('previewScanId') || url.searchParams.get('scanId') || null;
}

export function extractPreviewPropertyId(url: URL): string | null {
    return url.searchParams.get('previewPropertyId') || url.searchParams.get('propertyId') || null;
}

function consumeFragment(url: URL): string | null {
    const params = new URLSearchParams(url.hash.slice(1));
    if (!params.has('jwt')) return null;
    url.hash = '';
    if (typeof window !== 'undefined') window.history.replaceState(window.history.state, '', url.pathname + url.search);
    return params.get('jwt');
}

export async function getPreviewJwtToken(url: URL): Promise<string | null> {
    const fragment = consumeFragment(url);
    if (typeof window === 'undefined' || extractShareToken(url)) return null;
    const bridge = (window as Window & { FlutterBridge?: { getJwtToken?: () => Promise<string | null> } })
        .FlutterBridge;
    if (bridge?.getJwtToken) {
        try {
            const token = await bridge.getJwtToken();
            if (typeof token === 'string' && token.trim()) return token;
        } catch {
            // A standalone preview may still have a fragment.
        }
    }
    if (fragment || window.parent === window) return fragment;
    const parent = window.parent;
    return new Promise((resolve) => {
        const finish = (token: string | null) => {
            clearTimeout(timer);
            window.removeEventListener('message', listener);
            window.removeEventListener('pagehide', dispose);
            resolve(token);
        };
        const dispose = () => finish(null);
        const listener = (event: MessageEvent) => {
            if (event.source !== parent || event.origin !== dashboardOrigin) return;
            const data = event.data;
            if (
                data?.type === 'REALESTATE3D_AUTH_TOKEN' &&
                typeof data.token === 'string' &&
                data.token.trim() &&
                Object.keys(data).length === 2
            )
                finish(data.token);
        };
        const timer = setTimeout(dispose, 5000);
        window.addEventListener('message', listener);
        window.addEventListener('pagehide', dispose);
        parent.postMessage({ type: 'REALESTATE3D_REQUEST_TOKEN' }, dashboardOrigin);
    });
}

export async function recordPublicShareView(token: string, apiBaseUrl: string): Promise<void> {
    const beaconUrl = apiUrl(apiBaseUrl, `/api/v1/public/share/${encodeURIComponent(token)}/view`);
    if (typeof fetch !== 'function') return;
    try {
        // Single transport, single attempt: never retry ambiguous failures
        await fetch(beaconUrl, {
            method: 'POST',
            keepalive: true,
            headers: {
                Accept: 'application/json'
            }
        });
    } catch {
        // Beacon failures must never disrupt viewer experience
    }
}

export async function fetchPublicShare(token: string, apiBaseUrl: string): Promise<PropertyPublicShareDto> {
    const shareUrl = apiUrl(apiBaseUrl, `/api/v1/public/share/${encodeURIComponent(token)}`);
    const response = await fetch(shareUrl, {
        headers: {
            Accept: 'application/json'
        }
    });

    if (!response.ok) {
        throw new Error(`Failed to load public share (HTTP ${response.status}): ${response.statusText}`);
    }

    const raw = (await response.json()) as unknown;
    return normalizePropertyPayload(raw);
}

export async function fetchAuthenticatedPreview(
    scanId: string,
    apiBaseUrl: string,
    jwtToken: string | null
): Promise<PropertyPublicShareDto> {
    const previewUrl = apiUrl(apiBaseUrl, `/api/v1/scans/${encodeURIComponent(scanId)}/preview`);
    const headers: Record<string, string> = {
        Accept: 'application/json'
    };
    if (jwtToken) {
        headers.Authorization = `Bearer ${jwtToken}`;
    }

    const response = await fetch(previewUrl, { headers, redirect: 'error' });

    if (!response.ok) {
        throw new Error(`Failed to load scan preview (HTTP ${response.status}): ${response.statusText}`);
    }

    const preview = asRecord(await response.json()) ?? {};
    const rawScenes =
        Array.isArray(preview.scenes) && preview.scenes.length > 0
            ? preview.scenes
            : Array.isArray(preview.rooms)
              ? preview.rooms
              : [];
    const scenes = normalizeRoomsToScenes(rawScenes);
    const sceneConfig = normalizeSceneConfig(preview.sceneConfig, scenes);
    const assemblyMode = resolveAssemblyMode(preview.assemblyMode, scenes);

    const adapted: PropertyPublicShareDto = {
        scanId: asString(preview.scanId),
        propertyId: asString(preview.propertyId),
        title: asString(preview.propertyTitle) || 'معاينة العقار',
        district: asString(preview.district),
        city: asString(preview.city),
        listingType: 'Sale',
        price: 0,
        currency: 'EGP',
        areaSqm: 0,
        floorNumber: 0,
        roomsCount: scenes.length,
        bathroomsCount: 1,
        finishingType: 'جاهز للمعاينة',
        publicDescription: 'معاينة داخلية قبل النشر',
        officeContactName: asString(preview.officeContactName) || 'المكتب الرئيسي',
        officeContactPhone: asString(preview.officeContactPhone) || '+201000000000',
        captureMode: preview.captureMode === 'Walkthrough' ? 'Walkthrough' : 'RoomByRoom',
        dollhouseSupported: Boolean(preview.dollhouseSupported),
        assemblyMode,
        scenes,
        thumbnailUrl: typeof preview.thumbnailUrl === 'string' ? preview.thumbnailUrl : undefined,
        sceneConfig
    };

    const { scenesByKey, sceneItemsByKey } = buildPropertyIndexMaps(adapted);
    adapted.scenesByKey = scenesByKey;
    adapted.sceneItemsByKey = sceneItemsByKey;

    return adapted;
}

export async function fetchPropertyAssemblyPreview(
    propertyId: string,
    apiBaseUrl: string,
    jwtToken: string | null
): Promise<PropertyPublicShareDto> {
    const assemblyUrl = apiUrl(apiBaseUrl, `/api/v1/properties/${encodeURIComponent(propertyId)}/assembly`);
    const headers: Record<string, string> = {
        Accept: 'application/json'
    };
    if (jwtToken) {
        headers.Authorization = `Bearer ${jwtToken}`;
    }

    const response = await fetch(assemblyUrl, { headers, redirect: 'error' });

    if (!response.ok) {
        throw new Error(`Failed to load property assembly (HTTP ${response.status}): ${response.statusText}`);
    }

    const studio = asRecord(await response.json()) ?? {};
    const assembly = asRecord(studio.assembly) ?? {};
    const rawRooms = Array.isArray(assembly.rooms) ? assembly.rooms : [];
    const scenes = normalizeRoomsToScenes(rawRooms);
    const defaultInstanceId = typeof assembly.defaultInstanceId === 'string' ? assembly.defaultInstanceId : null;
    const eyeHeightMeters = typeof assembly.eyeHeightMeters === 'number' ? assembly.eyeHeightMeters : null;
    const sceneConfig = normalizeSceneConfig(
        {
            version: assembly.version,
            defaultInstanceId,
            eyeHeightMeters,
            scenes: []
        },
        scenes,
        defaultInstanceId,
        eyeHeightMeters
    );

    const stagedFurniture = normalizeStagedFurniture(assembly.stagedFurniture);
    const stagedFurnitureByRoom = groupStagedFurnitureByRoom(stagedFurniture);
    const listingStatus = normalizeListingStatus(studio.listingStatus);
    const branding = normalizeBranding(studio.branding, 'المكتب الرئيسي');

    const adapted: PropertyPublicShareDto = {
        propertyId: asString(studio.propertyId) || propertyId,
        title: asString(studio.propertyTitle) || 'معاينة تجميع الشقة',
        district: asString(studio.district),
        city: asString(studio.city),
        listingType: 'Sale',
        price: 0,
        currency: 'EGP',
        areaSqm: 0,
        floorNumber: 0,
        roomsCount: scenes.length,
        bathroomsCount: 1,
        finishingType: 'معاينة التجميع',
        publicDescription: 'معاينة الشقة المجمعة قبل النشر',
        officeContactName: branding?.displayName || 'المكتب الرئيسي',
        officeContactPhone: branding?.whatsAppNumber || '',
        captureMode: 'RoomByRoom',
        dollhouseSupported: true,
        assemblyMode: 'MultiRoom',
        defaultInstanceId: defaultInstanceId ?? sceneConfig.defaultSceneId ?? null,
        eyeHeightMeters: eyeHeightMeters ?? sceneConfig.eyeHeightMeters ?? 1.6,
        listingStatus,
        branding,
        stagedFurniture,
        stagedFurnitureByRoom,
        scenes,
        sceneConfig
    };

    const { scenesByKey, sceneItemsByKey } = buildPropertyIndexMaps(adapted);
    adapted.scenesByKey = scenesByKey;
    adapted.sceneItemsByKey = sceneItemsByKey;

    return adapted;
}

type PropertyAccessContext =
    | { mode: 'public'; token: string; apiBaseUrl: string; url: URL }
    | { mode: 'assembly-preview'; propertyId: string; apiBaseUrl: string; url: URL; jwtToken: string | null }
    | { mode: 'scan-preview'; scanId: string; apiBaseUrl: string; url: URL; jwtToken: string | null };

const propertyAccessContexts = new WeakMap<PropertyPublicShareDto, PropertyAccessContext>();

function registerPropertyAccessContext(property: PropertyPublicShareDto, ctx: PropertyAccessContext): void {
    propertyAccessContexts.set(property, ctx);
}

function buildAccessContextFromUrl(
    rawUrl?: string | URL,
    jwtToken: string | null = null
): PropertyAccessContext | null {
    const url =
        rawUrl instanceof URL
            ? rawUrl
            : new URL(rawUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost'));
    const apiBaseUrl = resolveApiBaseUrl(url);
    const shareToken = extractShareToken(url);
    if (shareToken) {
        return { mode: 'public', token: shareToken, apiBaseUrl, url };
    }
    const previewPropertyId = extractPreviewPropertyId(url);
    if (previewPropertyId) {
        return { mode: 'assembly-preview', propertyId: previewPropertyId, apiBaseUrl, url, jwtToken };
    }
    const previewScanId = extractPreviewScanId(url);
    if (previewScanId) {
        return { mode: 'scan-preview', scanId: previewScanId, apiBaseUrl, url, jwtToken };
    }
    return null;
}

export function isSignedModelUrlExpired(modelUrl: string, bufferMs = 30_000): boolean {
    if (!modelUrl) return false;
    try {
        const parsed = new URL(modelUrl, typeof window !== 'undefined' ? window.location.href : 'http://localhost');
        let amzDate = '';
        let amzExpires = '';
        parsed.searchParams.forEach((v, k) => {
            const lower = k.toLowerCase();
            if (lower === 'x-amz-date') amzDate = v;
            else if (lower === 'x-amz-expires') amzExpires = v;
        });
        if (!amzDate || !amzExpires) return false;
        const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
        if (!m) return false;
        const expiresSec = Number(amzExpires);
        if (!Number.isFinite(expiresSec) || expiresSec <= 0) return false;
        const issuedMs = Date.UTC(
            Number(m[1]),
            Number(m[2]) - 1,
            Number(m[3]),
            Number(m[4]),
            Number(m[5]),
            Number(m[6])
        );
        return Date.now() + bufferMs >= issuedMs + expiresSec * 1000;
    } catch {
        return false;
    }
}

export function findSceneModelByIdentity(
    property: PropertyPublicShareDto,
    roomKey: string,
    referenceModel?: SceneModelDto | null
): SceneModelDto | null {
    const scenes = property.scenes || [];
    if (referenceModel?.instanceId) {
        const byInstance = scenes.find((s) => s.instanceId === referenceModel.instanceId);
        if (byInstance) return byInstance;
    }
    if (referenceModel?.sourceScanId && referenceModel?.roomId) {
        const bySourceAndRoom = scenes.find(
            (s) => s.sourceScanId === referenceModel.sourceScanId && s.roomId === referenceModel.roomId
        );
        if (bySourceAndRoom) return bySourceAndRoom;
    }
    const byMap = property.scenesByKey?.get(roomKey);
    if (byMap) return byMap;

    const byKey = scenes.find((s) => (s.instanceId || s.sceneId) === roomKey || s.sceneId === roomKey);
    if (byKey) return byKey;

    if (referenceModel?.roomId) {
        const matches = scenes.filter((s) => s.roomId === referenceModel.roomId);
        if (matches.length === 1) return matches[0];
    }
    return null;
}

function syncStagedFurnitureUrls(target: PropertyPublicShareDto, refreshed: PropertyPublicShareDto): void {
    if (!Array.isArray(refreshed.stagedFurniture)) return;
    if (!Array.isArray(target.stagedFurniture)) {
        target.stagedFurniture = refreshed.stagedFurniture;
        target.stagedFurnitureByRoom = groupStagedFurnitureByRoom(target.stagedFurniture);
        return;
    }

    const freshByInstance = new Map<string, string>();
    const freshByAsset = new Map<string, string>();
    for (const item of refreshed.stagedFurniture) {
        if (item.signedModelUrl) {
            freshByInstance.set(item.instanceId, item.signedModelUrl);
            if (!freshByAsset.has(item.furnitureAssetId)) {
                freshByAsset.set(item.furnitureAssetId, item.signedModelUrl);
            }
        }
    }

    for (const item of target.stagedFurniture) {
        const nextUrl = freshByInstance.get(item.instanceId) ?? freshByAsset.get(item.furnitureAssetId);
        if (nextUrl) {
            item.signedModelUrl = nextUrl;
        }
    }
    target.stagedFurnitureByRoom = groupStagedFurnitureByRoom(target.stagedFurniture);
}

export async function renewPropertyShareOrPreview(
    property: PropertyPublicShareDto,
    fallbackUrl?: string | URL,
    overrideJwt?: string | null
): Promise<PropertyPublicShareDto> {
    const ctx = propertyAccessContexts.get(property) ?? buildAccessContextFromUrl(fallbackUrl, overrideJwt ?? null);
    if (!ctx) {
        throw new Error('Cannot renew model URLs without an active share or preview access context.');
    }

    // Read-only renewal via the original access mode (never fires a view beacon)
    if (ctx.mode === 'public') {
        const refreshed = await fetchPublicShare(ctx.token, ctx.apiBaseUrl);
        syncStagedFurnitureUrls(property, refreshed);
        registerPropertyAccessContext(refreshed, ctx);
        return refreshed;
    }

    let token = overrideJwt ?? ctx.jwtToken;
    const fetchPreview = () =>
        ctx.mode === 'assembly-preview'
            ? fetchPropertyAssemblyPreview(ctx.propertyId, ctx.apiBaseUrl, token)
            : fetchAuthenticatedPreview(ctx.scanId, ctx.apiBaseUrl, token);

    try {
        const refreshed = await fetchPreview();
        syncStagedFurnitureUrls(property, refreshed);
        registerPropertyAccessContext(refreshed, { ...ctx, jwtToken: token });
        return refreshed;
    } catch (err) {
        // Attempt in-memory bridge/parent token re-acquisition if available (never from URL/storage)
        const freshToken = await getPreviewJwtToken(ctx.url);
        if (freshToken && freshToken !== token) {
            token = freshToken;
            const refreshed = await fetchPreview();
            syncStagedFurnitureUrls(property, refreshed);
            registerPropertyAccessContext(refreshed, { ...ctx, jwtToken: token });
            return refreshed;
        }
        throw err;
    }
}

export async function renewSceneModel(
    property: PropertyPublicShareDto,
    roomKey: string,
    referenceModel?: SceneModelDto | null,
    fallbackUrl?: string | URL,
    overrideJwt?: string | null
): Promise<SceneModelDto | null> {
    const refreshed = await renewPropertyShareOrPreview(property, fallbackUrl, overrideJwt);
    for (const existing of property.scenes || []) {
        const key = existing.instanceId || existing.sceneId;
        const updated = findSceneModelByIdentity(refreshed, key, existing);
        if (updated?.signedModelUrl) {
            existing.signedModelUrl = updated.signedModelUrl;
        }
    }
    return findSceneModelByIdentity(refreshed, roomKey, referenceModel);
}

export async function loadRealEstateBootstrap(rawUrl?: string | URL): Promise<RealEstateBootstrapResult> {
    const url =
        rawUrl instanceof URL
            ? rawUrl
            : new URL(rawUrl || (typeof window !== 'undefined' ? window.location.href : 'http://localhost'));
    const apiBaseUrl = resolveApiBaseUrl(url);

    // 1. Public Share Mode
    const shareToken = extractShareToken(url);
    if (shareToken) {
        consumeFragment(url);
        const property = await fetchPublicShare(shareToken, apiBaseUrl);
        void recordPublicShareView(shareToken, apiBaseUrl);
        registerPropertyAccessContext(property, { mode: 'public', token: shareToken, apiBaseUrl, url });
        const activeSceneId =
            property.defaultInstanceId ||
            property.sceneConfig?.defaultSceneId ||
            property.scenes[0]?.instanceId ||
            property.scenes[0]?.sceneId ||
            '';
        return {
            mode: 'public',
            property,
            activeSceneId
        };
    }

    // 2. Authenticated Property Assembly Preview Mode
    const previewPropertyId = extractPreviewPropertyId(url);
    if (previewPropertyId) {
        const jwt = await getPreviewJwtToken(url);
        const property = await fetchPropertyAssemblyPreview(previewPropertyId, apiBaseUrl, jwt);
        registerPropertyAccessContext(property, {
            mode: 'assembly-preview',
            propertyId: previewPropertyId,
            apiBaseUrl,
            url,
            jwtToken: jwt
        });
        const activeSceneId =
            property.defaultInstanceId ||
            property.sceneConfig?.defaultSceneId ||
            property.scenes[0]?.instanceId ||
            property.scenes[0]?.sceneId ||
            '';
        return {
            mode: 'preview',
            property,
            activeSceneId
        };
    }

    // 3. Authenticated Single-Scan Preview Mode
    const previewScanId = extractPreviewScanId(url);
    if (previewScanId) {
        const jwt = await getPreviewJwtToken(url);
        const property = await fetchAuthenticatedPreview(previewScanId, apiBaseUrl, jwt);
        registerPropertyAccessContext(property, {
            mode: 'scan-preview',
            scanId: previewScanId,
            apiBaseUrl,
            url,
            jwtToken: jwt
        });
        const activeSceneId = property.sceneConfig?.defaultSceneId || property.scenes[0]?.sceneId || '';
        return {
            mode: 'preview',
            property,
            activeSceneId
        };
    }

    throw new Error('No valid public share token, previewPropertyId, or previewScanId found in URL.');
}
