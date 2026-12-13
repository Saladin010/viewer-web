import type { BoundingBox, ContainerResource, RenderComponent } from 'playcanvas';
import { Asset, Entity, Mat4, Vec3, platform } from 'playcanvas';

import type { CreateViewerOptions } from '../options';
import { defaultSettings } from '../schemas/defaults';
import type { ViewerHandle } from '../types';

import { FurnitureAssetCache } from './furniture-cache';
import {
    applyLocalCropBoundsToEntity,
    applyTransformToEntity,
    claimRoomEntityOwnership,
    computeOrbitPoseForBound,
    computeStudioOrbitPose,
    computeUnifiedBoundingBox,
    disposeAssetOnce,
    disposeOwnedRoomEntity,
    disposeRoomEntities,
    extractFilename,
    findInitialUnownedGlbEntity,
    GLB_ENTITY_NAME,
    isGlbUrl,
    loadGlbEntity,
    loadGlbEntityWithTransform,
    runBoundedConcurrency
} from './glb-utils';
import { RealEstateHUD } from './hud';
import {
    buildPropertyIndexMaps,
    isSignedModelUrlExpired,
    loadRealEstateBootstrap,
    renewPropertyShareOrPreview,
    renewSceneModel
} from './loader';
import type {
    PropertyPublicShareDto,
    RealEstateBootstrapResult,
    SceneItemDto,
    SceneModelDto,
    StagedFurnitureDto
} from './types';
import { attachContextLossListeners, buildReloadEmptyUrl, checkWebGL2Support, shouldStartEmptyFromUrl } from './webgl';

export type CreateViewerFn = (options: CreateViewerOptions) => Promise<ViewerHandle>;

export interface RealEstateViewerOptions {
    container?: HTMLElement;
    url?: URL;
    apiBaseUrl?: string;
    token?: string;
    previewScanId?: string;
    jwtToken?: string;
    mobile?: boolean;
}

export interface RealEstateViewerHandle {
    viewer: ViewerHandle | null;
    hud: RealEstateHUD;
    property: PropertyPublicShareDto;
    activeSceneId: string;
    switchRoom: (sceneId: string, targetPose?: { position: number[]; lookAt: number[] }) => Promise<void>;
    setFurnished: (enabled: boolean) => void;
    destroy: () => void;
}

interface LoadedRoom {
    key: string;
    model: SceneModelDto;
    entity: Entity;
    asset: Asset | null;
}

interface RoomFurnitureMount {
    roomKey: string;
    furnitureRoot: Entity;
    acquiredAssetIds: string[];
    mountedInstanceIds: Set<string>;
    abortController: AbortController | null;
    loaded: boolean;
    loading: boolean;
}

const DESKTOP_MULTI_ROOM_CONCURRENCY = 3;
const MOBILE_MULTI_ROOM_CONCURRENCY = 1;
const MOBILE_MAX_RESIDENT_ROOMS = 3;
const ROOM_FLY_DURATION_SEC = 0.8;
const FURNITURE_KEY_LIGHT_NAME = 'reFurnitureKeyLight';

const computeContainerMinY = (containerEntity: Entity): number => {
    const renders = containerEntity.findComponents('render') as RenderComponent[];
    const invRoot = new Mat4().copy(containerEntity.getWorldTransform()).invert();
    const relMat = new Mat4();
    const corner = new Vec3();
    const out = new Vec3();
    let minY = Infinity;

    for (const render of renders) {
        for (const mi of render.meshInstances) {
            const aabb = mi.mesh?.aabb ?? mi.aabb;
            if (!aabb) continue;
            relMat.mul2(invRoot, mi.node.getWorldTransform());
            const bMin = aabb.getMin();
            const bMax = aabb.getMax();
            for (let i = 0; i < 8; i++) {
                corner.set(i & 1 ? bMax.x : bMin.x, i & 2 ? bMax.y : bMin.y, i & 4 ? bMax.z : bMin.z);
                relMat.transformPoint(corner, out);
                if (out.y < minY) minY = out.y;
            }
        }
    }

    return Number.isFinite(minY) ? minY : 0;
};

const detectMobileDevice = (override?: boolean): boolean => {
    if (typeof override === 'boolean') return override;
    if (platform.mobile) return true;
    if (typeof navigator !== 'undefined' && platform.touch && /macintosh/i.test(navigator.userAgent)) {
        return true;
    }
    return false;
};

const detectStandalonePreview = (mode: 'public' | 'preview'): boolean => {
    if (mode !== 'preview' || typeof window === 'undefined') return false;
    const bridge = (window as Window & { FlutterBridge?: { getJwtToken?: () => Promise<string | null> } })
        .FlutterBridge;
    return window.parent === window && !bridge?.getJwtToken;
};

/**
 * Initializes the RealEstate3D experience with dual public/preview bootstrap,
 * progressive MultiRoom .glb loading (desktop concurrency = 3 with full residency;
 * mobile concurrency = 1 with O(1) 3-room LRU eviction and active-room pinning),
 * clean 3D-first Arabic RTL HUD + Details modal, Studio-matched orbit navigation,
 * latest-request camera cancellation, and localized WebGL2/context-loss recovery.
 */
export async function initRealEstateViewer(
    createViewerFn: CreateViewerFn,
    options: RealEstateViewerOptions = {}
): Promise<RealEstateViewerHandle> {
    const container = options.container || document.body;
    const currentUrl =
        options.url || (typeof window !== 'undefined' ? new URL(window.location.href) : new URL('http://localhost'));
    const isMobile = detectMobileDevice(options.mobile);

    // 1. WebGL2 capability detection
    const isWebGL2Supported = checkWebGL2Support();

    // 2. Fetch bootstrap data (public share or authenticated preview)
    const bootstrap: RealEstateBootstrapResult = await loadRealEstateBootstrap(currentUrl);
    const { property } = bootstrap;
    const isStandalonePreview = detectStandalonePreview(bootstrap.mode);

    // MED-01: Build O(1) lookup maps keyed by instanceId || sceneId
    const indexedMaps = buildPropertyIndexMaps(property);
    const scenesByKey: Map<string, SceneModelDto> = property.scenesByKey ?? indexedMaps.scenesByKey;
    const sceneItemsByKey: Map<string, SceneItemDto> = property.sceneItemsByKey ?? indexedMaps.sceneItemsByKey;

    const getSceneKey = (s?: SceneModelDto | null): string => (s ? s.instanceId || s.sceneId : '');

    let activeSceneId =
        bootstrap.activeSceneId ||
        property.defaultInstanceId ||
        property.sceneConfig?.defaultSceneId ||
        getSceneKey(property.scenes[0]);

    const activeSceneModel = scenesByKey.get(activeSceneId) || property.scenes[0];
    if (!activeSceneModel) {
        throw new Error('No 3D scenes found for this property.');
    }
    activeSceneId = getSceneKey(activeSceneModel);

    const isMultiRoom =
        property.assemblyMode === 'MultiRoom' &&
        property.scenes.length > 0 &&
        property.scenes.every((s) => s.format === 'glb' || isGlbUrl(s.signedModelUrl));

    let viewerHandle: ViewerHandle | null = null;
    let cleanupContextLoss: (() => void) | null = null;
    let cleanupContextMenu: (() => void) | null = null;
    let loadedChangedHandle: { off: () => void } | null = null;
    let firstFrameHandle: { off: () => void } | null = null;
    let appUpdateHandler: (() => void) | null = null;
    let currentGsplatEntity: Entity | null = null;
    let currentGsplatAsset: Asset | null = null;
    let furnitureCache: FurnitureAssetCache | null = null;
    let furnitureKeyLight: Entity | null = null;
    let pendingShareRenewal: Promise<PropertyPublicShareDto> | null = null;
    let destroyed = false;
    let contextLost = false;
    let navigationRequestId = 0;

    const stagedFurniture = property.stagedFurniture ?? [];
    const stagedByRoom = property.stagedFurnitureByRoom ?? new Map<string, StagedFurnitureDto[]>();
    const hasStagedFurniture = stagedFurniture.length > 0;
    let isFurnished = hasStagedFurniture && !shouldStartEmptyFromUrl(currentUrl);

    const getViewportAspect = (): number => {
        const canvasEl = viewerHandle?.app?.graphicsDevice?.canvas as HTMLCanvasElement | undefined;
        if (canvasEl && canvasEl.clientHeight > 0) {
            return canvasEl.clientWidth / canvasEl.clientHeight;
        }
        if (container && container.clientHeight > 0) {
            return container.clientWidth / container.clientHeight;
        }
        if (typeof window !== 'undefined' && window.innerHeight > 0) {
            return window.innerWidth / window.innerHeight;
        }
        return 16 / 9;
    };

    const adaptFovForViewport = (baseFov: number, aspect: number): number => {
        if (aspect < 1) {
            return Math.min(78, Math.round(baseFov / Math.max(0.64, aspect * 1.15)));
        }
        return baseFov;
    };

    // MultiRoom runtime registries: Map insertion order tracks LRU -> MRU in O(1)
    const loadedRooms = new Map<string, LoadedRoom>();
    const pendingRoomLoads = new Map<string, Promise<LoadedRoom | null>>();
    const roomLatestRequestId = new Map<string, number>();
    const roomFurnitureMounts = new Map<string, RoomFurnitureMount>();
    let mobileQueueTail: Promise<void> = Promise.resolve();
    let apartmentBbox: BoundingBox | null = null;
    let downloadAndMountRoom:
        | ((
              roomModel: SceneModelDto,
              roomKey: string,
              requestIdForProgress?: number,
              isPreload?: boolean
          ) => Promise<LoadedRoom | null>)
        | null = null;

    const abortRoomFurnitureLoad = (roomKey: string) => {
        const mount = roomFurnitureMounts.get(roomKey);
        if (mount?.abortController) {
            mount.abortController.abort();
            mount.abortController = null;
            mount.loading = false;
        }
    };

    const abortAllPendingFurnitureLoads = () => {
        for (const mount of roomFurnitureMounts.values()) {
            if (mount.abortController) {
                mount.abortController.abort();
                mount.abortController = null;
                mount.loading = false;
            }
        }
    };

    const cleanupRoomFurniture = (roomKey: string) => {
        const mount = roomFurnitureMounts.get(roomKey);
        if (!mount) return;
        roomFurnitureMounts.delete(roomKey);
        if (mount.abortController) {
            mount.abortController.abort();
            mount.abortController = null;
        }
        mount.loading = false;
        mount.furnitureRoot.remove();
        mount.furnitureRoot.destroy();
        if (furnitureCache) {
            for (const assetId of mount.acquiredAssetIds) {
                furnitureCache.release(assetId);
            }
        }
        mount.acquiredAssetIds.length = 0;
        mount.mountedInstanceIds.clear();
    };

    const touchResidentRoom = (key: string): LoadedRoom | undefined => {
        const existing = loadedRooms.get(key);
        if (!existing) return undefined;
        loadedRooms.delete(key);
        loadedRooms.set(key, existing);
        return existing;
    };

    const evictLruInactiveRoom = (pinnedKeys: ReadonlySet<string>): boolean => {
        if (!viewerHandle) return false;
        const app = viewerHandle.app;
        for (const [candidateKey, candidate] of loadedRooms) {
            if (pinnedKeys.has(candidateKey)) continue;
            loadedRooms.delete(candidateKey);
            cleanupRoomFurniture(candidateKey);
            disposeOwnedRoomEntity(app, candidate.entity, candidate.asset);
            return true;
        }
        return false;
    };

    const insertResidentRoom = (entry: LoadedRoom, pinnedKeys?: ReadonlySet<string>) => {
        if (!viewerHandle) return;
        if (loadedRooms.has(entry.key)) {
            loadedRooms.delete(entry.key);
            loadedRooms.set(entry.key, entry);
            return;
        }
        if (isMobile) {
            const pinned = new Set<string>(pinnedKeys);
            pinned.add(activeSceneId);
            pinned.add(entry.key);
            while (loadedRooms.size >= MOBILE_MAX_RESIDENT_ROOMS) {
                if (!evictLruInactiveRoom(pinned)) {
                    if (!evictLruInactiveRoom(new Set([activeSceneId, entry.key]))) {
                        if (!evictLruInactiveRoom(new Set([entry.key]))) break;
                    }
                }
            }
        }
        loadedRooms.set(entry.key, entry);
    };

    const refreshApartmentBounds = () => {
        if (!viewerHandle || loadedRooms.size === 0) return;
        const entities: Entity[] = [];
        for (const room of loadedRooms.values()) {
            entities.push(room.entity);
        }
        apartmentBbox = computeUnifiedBoundingBox(entities);
        if (apartmentBbox) {
            viewerHandle.events.fire('realestate:setAssemblyBbox', apartmentBbox);
        }
    };

    const resolvePoseForRoom = (
        roomKey: string,
        targetEntity?: Entity | null,
        explicitPose?: { position: number[]; lookAt: number[]; fov?: number }
    ): { position: number[]; target: number[]; fov: number } | null => {
        const aspect = getViewportAspect();
        if (explicitPose?.position?.length >= 3 && explicitPose?.lookAt?.length >= 3) {
            return {
                position: explicitPose.position,
                target: explicitPose.lookAt,
                fov: adaptFovForViewport(explicitPose.fov ?? 50, aspect)
            };
        }

        const sceneItem = sceneItemsByKey.get(roomKey);
        const sceneModel = scenesByKey.get(roomKey);
        const saved = sceneItem?.spawnPose ?? sceneItem?.defaultSpawnPose ?? sceneModel?.spawnPose;
        if (saved?.position?.length >= 3 && saved?.lookAt?.length >= 3) {
            return {
                position: saved.position,
                target: saved.lookAt,
                fov: adaptFovForViewport(saved.fov ?? 50, aspect)
            };
        }

        const entity = targetEntity ?? loadedRooms.get(roomKey)?.entity ?? null;
        return computeStudioOrbitPose(entity, aspect);
    };

    const moveCameraToPose = (pose: { position: number[]; target: number[]; fov: number }, immediate = false) => {
        if (!viewerHandle || destroyed || contextLost) return;
        viewerHandle.state.gamingControls = false;
        viewerHandle.state.animationPaused = true;
        viewerHandle.state.cameraMode = 'orbit';
        viewerHandle.events.fire('realestate:gotoPose', {
            position: pose.position,
            target: pose.target,
            fov: pose.fov,
            duration: ROOM_FLY_DURATION_SEC,
            immediate
        });
    };

    const applyStudioOrbitForScene = (sceneId: string, targetEntity?: Entity | null, immediate = false) => {
        if (!viewerHandle || destroyed || contextLost) return;
        viewerHandle.state.gamingControls = false;
        viewerHandle.state.animationPaused = true;
        viewerHandle.state.cameraMode = 'orbit';

        const resolved = resolvePoseForRoom(sceneId, targetEntity);
        if (resolved) {
            moveCameraToPose(resolved, immediate);
            return;
        }

        const app = viewerHandle.app;
        const glb = targetEntity ?? (app.root.findByName(GLB_ENTITY_NAME) as Entity | null);
        const computed = computeStudioOrbitPose(glb, getViewportAspect());
        if (computed) {
            moveCameraToPose(computed, immediate);
        } else {
            viewerHandle.frameScene();
        }
    };

    const shouldRetainOverviewOnReset = (): boolean => {
        if (!isMultiRoom || !apartmentBbox) return false;
        if (!isMobile) return true;
        return property.scenes.length <= MOBILE_MAX_RESIDENT_ROOMS;
    };

    // Callbacks for HUD
    let loadFurnitureForRoom: (roomKey: string) => Promise<void> = async () => undefined;

    const setFurnished = (enabled: boolean) => {
        if (destroyed || contextLost) return;
        isFurnished = enabled;
        hud.setFurnishedState(enabled);

        if (!enabled) {
            abortAllPendingFurnitureLoads();
        }

        // O(R_mounted) toggle on sibling world-root furniture containers
        for (const mount of roomFurnitureMounts.values()) {
            mount.furnitureRoot.enabled = enabled;
        }

        if (enabled) {
            void loadFurnitureForRoom(activeSceneId);
            if (!isMobile) {
                for (const key of loadedRooms.keys()) {
                    if (key !== activeSceneId) {
                        void loadFurnitureForRoom(key);
                    }
                }
            }
        }

        if (viewerHandle?.app) {
            viewerHandle.app.renderNextFrame = true;
        }
    };

    const callbacks = {
        onSelectRoom: async (roomId: string) => {
            await switchRoom(roomId);
        },
        onResetCamera: () => {
            if (destroyed || contextLost || !viewerHandle) return;
            navigationRequestId++;
            if (shouldRetainOverviewOnReset() && apartmentBbox) {
                const overview = computeOrbitPoseForBound(apartmentBbox, getViewportAspect());
                if (overview) {
                    moveCameraToPose(overview, false);
                    return;
                }
            }
            applyStudioOrbitForScene(activeSceneId, loadedRooms.get(activeSceneId)?.entity ?? null, false);
        },
        onHotspotClicked: async (targetSceneId: string, targetPose?: { position: number[]; lookAt: number[] }) => {
            await switchRoom(targetSceneId, targetPose);
        },
        initialFurnished: isFurnished,
        onToggleFurnished: (enabled: boolean) => {
            setFurnished(enabled);
        }
    };

    // 3. Initialize clean 3D-first HUD
    const hud = new RealEstateHUD(container, property, activeSceneId, callbacks);

    // If WebGL2 is not supported, show fallback card immediately
    if (!isWebGL2Supported) {
        hud.showFallbackCard('متصفحك لا يدعم WebGL2 لتشغيل النماذج ثلاثية الأبعاد مباشرة.');
        return {
            viewer: null,
            hud,
            property,
            activeSceneId,
            switchRoom: async () => undefined,
            setFurnished: () => undefined,
            destroy: () => hud.destroy()
        };
    }

    const enqueueMobileLoad = <T>(task: () => Promise<T>): Promise<T> => {
        const next = mobileQueueTail.then(task, task);
        mobileQueueTail = next.then(
            (): void => undefined,
            (): void => undefined
        );
        return next;
    };

    const resolveFreshModelUrl = async (
        roomKey: string,
        roomModel: SceneModelDto,
        forceRenew = false
    ): Promise<string> => {
        if (!forceRenew && !isSignedModelUrlExpired(roomModel.signedModelUrl)) {
            return roomModel.signedModelUrl;
        }
        const renewed = await renewSceneModel(property, roomKey, roomModel, currentUrl, options.jwtToken ?? null);
        if (renewed?.signedModelUrl) {
            roomModel.signedModelUrl = renewed.signedModelUrl;
            const mapped = scenesByKey.get(roomKey);
            if (mapped) mapped.signedModelUrl = renewed.signedModelUrl;
        }
        return roomModel.signedModelUrl;
    };

    // 4. Create PlayCanvas Viewer instance in pure Studio-matched Orbit mode
    try {
        const initialFilename = extractFilename(
            activeSceneModel.signedModelUrl,
            isGlbUrl(activeSceneModel.signedModelUrl) ? 'scene.glb' : 'scene.sog'
        );
        const contentFilename = initialFilename.toLowerCase().endsWith('.glb')
            ? initialFilename
            : initialFilename.toLowerCase().endsWith('.sog') || initialFilename.toLowerCase().endsWith('.ply')
              ? initialFilename
              : isGlbUrl(activeSceneModel.signedModelUrl)
                ? 'scene.glb'
                : 'scene.sog';

        const initialSceneItem = sceneItemsByKey.get(activeSceneId);
        const initialSpawn =
            initialSceneItem?.spawnPose ?? initialSceneItem?.defaultSpawnPose ?? activeSceneModel.spawnPose;
        const viewerSettings = defaultSettings('environment');
        if (initialSpawn?.position?.length >= 3 && initialSpawn?.lookAt?.length >= 3) {
            viewerSettings.cameras = [
                {
                    initial: {
                        position: [
                            Number(initialSpawn.position[0]) || 0,
                            Number(initialSpawn.position[1]) || 1.6,
                            Number(initialSpawn.position[2]) || 0
                        ],
                        target: [
                            Number(initialSpawn.lookAt[0]) || 0,
                            Number(initialSpawn.lookAt[1]) || 1.6,
                            Number(initialSpawn.lookAt[2]) || 0
                        ],
                        fov: adaptFovForViewport(initialSpawn.fov ?? 50, getViewportAspect())
                    }
                }
            ];
            viewerSettings.startMode = 'default';
        }

        viewerHandle = await createViewerFn({
            container,
            settings: viewerSettings,
            contentUrl: activeSceneModel.signedModelUrl,
            contentFilename,
            renderer: 'webgl',
            ui: false,
            noanim: true,
            exposeGlobals: true
        });

        // Re-mount HUD inside .sse-viewer so canvas fills 100% cleanly behind it
        hud.attachToContainer(container);

        // Lock mobile/desktop controls to Studio-matched Orbit (1-finger/LMB rotate, 2-finger/RMB pan, pinch/wheel zoom)
        viewerHandle.state.gamingControls = false;
        viewerHandle.state.animationPaused = true;
        viewerHandle.events.fire('realestate:setVerticalFovLock', true);
        viewerHandle.events.fire('realestate:lockOrbit', true);

        const app = viewerHandle.app;
        const canvas = app.graphicsDevice.canvas as HTMLCanvasElement;

        const ensureFurnitureLighting = () => {
            if (furnitureKeyLight || destroyed || contextLost) return;
            if (
                app.scene.ambientLight.r === 0 &&
                app.scene.ambientLight.g === 0 &&
                app.scene.ambientLight.b === 0
            ) {
                app.scene.ambientLight.set(0.55, 0.55, 0.55);
            }
            const light = new Entity(FURNITURE_KEY_LIGHT_NAME, app);
            light.addComponent('light', {
                type: 'directional',
                intensity: 0.9,
                castShadows: false
            });
            light.setLocalEulerAngles(48, 35, 0);
            app.root.addChild(light);
            furnitureKeyLight = light;
        };

        const renewFurnitureUrl = async (assetId: string): Promise<string | null> => {
            if (destroyed || contextLost) return null;
            if (!pendingShareRenewal) {
                pendingShareRenewal = renewPropertyShareOrPreview(
                    property,
                    currentUrl,
                    options.jwtToken ?? null
                ).finally(() => {
                    pendingShareRenewal = null;
                });
            }
            const refreshed = await pendingShareRenewal;
            const match = (refreshed.stagedFurniture ?? []).find((f) => f.furnitureAssetId === assetId);
            return match?.signedModelUrl ?? null;
        };

        furnitureCache = new FurnitureAssetCache({
            app,
            renewUrl: renewFurnitureUrl
        });

        loadFurnitureForRoom = async (roomKey: string): Promise<void> => {
            if (destroyed || contextLost || !isFurnished || !furnitureCache) return;
            const items = stagedByRoom.get(roomKey);
            if (!items || items.length === 0) return;

            if (isMobile && roomKey !== activeSceneId) {
                return;
            }

            let mount = roomFurnitureMounts.get(roomKey);
            if (!mount) {
                // Sibling world-root Entity per roomInstanceId (never inside transformed room entities)
                const furnitureRoot = new Entity(`furnitureRoot:${roomKey}`, app);
                furnitureRoot.enabled = isFurnished;
                app.root.addChild(furnitureRoot);
                mount = {
                    roomKey,
                    furnitureRoot,
                    acquiredAssetIds: [],
                    mountedInstanceIds: new Set<string>(),
                    abortController: null,
                    loaded: false,
                    loading: false
                };
                roomFurnitureMounts.set(roomKey, mount);
            }

            mount.furnitureRoot.enabled = isFurnished;
            if (mount.loaded || mount.loading) return;

            const remainingItems = items.filter((item) => !mount!.mountedInstanceIds.has(item.instanceId));
            if (remainingItems.length === 0) {
                mount.loaded = true;
                return;
            }

            const abortCtrl = new AbortController();
            mount.abortController = abortCtrl;
            mount.loading = true;
            const concurrency = isMobile ? MOBILE_MULTI_ROOM_CONCURRENCY : DESKTOP_MULTI_ROOM_CONCURRENCY;

            try {
                await runBoundedConcurrency(remainingItems, concurrency, async (item) => {
                    if (
                        abortCtrl.signal.aborted ||
                        destroyed ||
                        contextLost ||
                        !isFurnished ||
                        !furnitureCache ||
                        (isMobile && roomKey !== activeSceneId)
                    ) {
                        return;
                    }

                    const currentRoomMounted = isMultiRoom ? loadedRooms.has(roomKey) : roomKey === activeSceneId;
                    if (!currentRoomMounted) return;

                    const asset = await furnitureCache.acquire(
                        item.furnitureAssetId,
                        item.signedModelUrl,
                        abortCtrl.signal
                    );

                    const stillValid =
                        !abortCtrl.signal.aborted &&
                        !destroyed &&
                        !contextLost &&
                        isFurnished &&
                        roomFurnitureMounts.get(roomKey) === mount &&
                        (!isMobile || roomKey === activeSceneId);

                    if (!stillValid) {
                        furnitureCache.release(item.furnitureAssetId);
                        return;
                    }

                    const resource = asset.resource as ContainerResource;
                    const containerEntity = resource.instantiateRenderEntity();
                    containerEntity.name = item.label?.trim() || `${item.furnitureAssetId}.glb`;

                    const minY = computeContainerMinY(containerEntity);
                    const floorOffsetY = Number.isFinite(minY) ? -minY : 0;

                    const furniturePivotNode = new Entity('furniturePivotNode', app);
                    furniturePivotNode.setLocalPosition(0, floorOffsetY, 0);
                    furniturePivotNode.addChild(containerEntity);

                    const furnitureEntity = new Entity(`furniture:${item.instanceId}`, app);
                    furnitureEntity.addChild(furniturePivotNode);
                    applyTransformToEntity(furnitureEntity, item.transform);

                    ensureFurnitureLighting();
                    mount.furnitureRoot.addChild(furnitureEntity);
                    mount.acquiredAssetIds.push(item.furnitureAssetId);
                    mount.mountedInstanceIds.add(item.instanceId);
                    app.renderNextFrame = true;
                });

                if (!abortCtrl.signal.aborted && mount.mountedInstanceIds.size >= items.length) {
                    mount.loaded = true;
                }
            } catch (err) {
                if (!abortCtrl.signal.aborted && !destroyed && !contextLost) {
                    console.warn(`[RealEstate3D] Furniture load error in room ${roomKey}:`, err);
                }
            } finally {
                if (mount.abortController === abortCtrl) {
                    mount.abortController = null;
                    mount.loading = false;
                }
            }
        };
        const preventContextMenu = (e: Event) => e.preventDefault();
        canvas.addEventListener('contextmenu', preventContextMenu);
        cleanupContextMenu = () => {
            canvas.removeEventListener('contextmenu', preventContextMenu);
        };

        const applySceneTransforms = (entity: Entity | null, sceneKey: string) => {
            if (!entity) return;
            const sceneItem = sceneItemsByKey.get(sceneKey);
            const sceneModel = scenesByKey.get(sceneKey);
            const transform = sceneItem?.transform ?? sceneModel?.transform;
            if (transform) {
                applyTransformToEntity(entity, transform);
            } else if (sceneItem?.floorEulerDeg && sceneItem.floorEulerDeg.length >= 3) {
                entity.setLocalEulerAngles(
                    sceneItem.floorEulerDeg[0],
                    sceneItem.floorEulerDeg[1],
                    sceneItem.floorEulerDeg[2]
                );
            }
            applyLocalCropBoundsToEntity(entity, sceneItem?.cropBounds ?? sceneModel?.cropBounds ?? null);
            app.renderNextFrame = true;
        };

        downloadAndMountRoom = async (
            roomModel: SceneModelDto,
            roomKey: string,
            requestIdForProgress?: number,
            isPreload = false
        ): Promise<LoadedRoom | null> => {
            if (destroyed || contextLost || !viewerHandle) return null;

            const existingResident = touchResidentRoom(roomKey);
            if (existingResident) return existingResident;

            const existingPending = pendingRoomLoads.get(roomKey);
            if (existingPending) return existingPending;

            const executeDownload = async (): Promise<LoadedRoom | null> => {
                if (destroyed || contextLost || !viewerHandle) return null;

                // Skip superseded on-demand requests before starting network transfer
                if (
                    isMobile &&
                    !isPreload &&
                    requestIdForProgress !== undefined &&
                    roomLatestRequestId.get(roomKey) !== navigationRequestId
                ) {
                    return null;
                }

                const alreadyResident = touchResidentRoom(roomKey);
                if (alreadyResident) return alreadyResident;

                const sceneItem = sceneItemsByKey.get(roomKey);
                const filename = extractFilename(roomModel.signedModelUrl, `${roomKey}.glb`);
                const roomLabel = roomModel.displayLabel || roomModel.label;

                const onProgress =
                    requestIdForProgress !== undefined
                        ? (pct: number) => {
                              if (!destroyed && !contextLost && navigationRequestId === requestIdForProgress) {
                                  hud.setRoomLoading(true, roomLabel, pct);
                              }
                          }
                        : undefined;

                const attemptLoad = (urlToLoad: string): Promise<{ entity: Entity; asset: Asset }> =>
                    loadGlbEntityWithTransform(
                        app,
                        urlToLoad,
                        sceneItem?.transform ?? roomModel.transform ?? null,
                        roomKey,
                        filename,
                        onProgress,
                        () => destroyed || contextLost
                    );

                let result: { entity: Entity; asset: Asset };
                try {
                    const initialUrl = await resolveFreshModelUrl(roomKey, roomModel, false);
                    result = await attemptLoad(initialUrl);
                } catch (firstErr) {
                    if (destroyed || contextLost) return null;
                    try {
                        const renewedUrl = await resolveFreshModelUrl(roomKey, roomModel, true);
                        result = await attemptLoad(renewedUrl);
                    } catch {
                        throw firstErr;
                    }
                }

                if (destroyed || contextLost) {
                    disposeOwnedRoomEntity(app, result.entity, result.asset);
                    return null;
                }

                applyLocalCropBoundsToEntity(result.entity, sceneItem?.cropBounds ?? roomModel.cropBounds ?? null);
                const loaded: LoadedRoom = {
                    key: roomKey,
                    model: roomModel,
                    entity: result.entity,
                    asset: result.asset
                };
                insertResidentRoom(loaded);
                refreshApartmentBounds();
                app.renderNextFrame = true;
                if (isFurnished && (!isMobile || roomKey === activeSceneId)) {
                    void loadFurnitureForRoom(roomKey);
                }
                return loaded;
            };

            const loadPromise = (isMobile ? enqueueMobileLoad(executeDownload) : executeDownload())
                .catch((err): LoadedRoom | null => {
                    if (!destroyed && !contextLost) {
                        console.warn(`[RealEstate3D] Failed to load room ${roomKey}:`, err);
                    }
                    return null;
                })
                .finally(() => {
                    pendingRoomLoads.delete(roomKey);
                });

            pendingRoomLoads.set(roomKey, loadPromise);
            return loadPromise;
        };

        const loadRemainingRoomsProgressively = async () => {
            if (!isMultiRoom || !viewerHandle || destroyed || contextLost) return;

            const remaining = property.scenes.filter((s) => getSceneKey(s) !== activeSceneId);
            const totalRooms = property.scenes.length;

            // On mobile with >3 rooms, keep only active room initially and load targets on demand
            if (isMobile && totalRooms > MOBILE_MAX_RESIDENT_ROOMS) {
                return;
            }

            let loadedCount = loadedRooms.size;
            if (remaining.length === 0) {
                hud.setLoadingProgress(totalRooms, totalRooms);
                return;
            }

            hud.setLoadingProgress(loadedCount, totalRooms);
            const concurrency = isMobile ? MOBILE_MULTI_ROOM_CONCURRENCY : DESKTOP_MULTI_ROOM_CONCURRENCY;

            await runBoundedConcurrency(remaining, concurrency, async (roomModel) => {
                if (destroyed || contextLost || !viewerHandle) return;
                const key = getSceneKey(roomModel);
                const loaded = await downloadAndMountRoom?.(roomModel, key, undefined, true);
                if (destroyed || contextLost) return;
                loadedCount = loaded ? loadedRooms.size : loadedCount + 1;
                hud.setLoadingProgress(Math.min(loadedCount, totalRooms), totalRooms);
            });

            if (!destroyed && !contextLost) {
                hud.setLoadingProgress(totalRooms, totalRooms);
                refreshApartmentBounds();
            }
        };

        let initialFramed = false;
        let progressiveStarted = false;
        const finalizeInitialRoom = () => {
            if (destroyed || contextLost) return;
            const glbEntity = findInitialUnownedGlbEntity(app);
            if (glbEntity) {
                const initialAsset = claimRoomEntityOwnership(glbEntity, activeSceneId);
                applySceneTransforms(glbEntity, activeSceneId);
                if (isMultiRoom && !loadedRooms.has(activeSceneId)) {
                    insertResidentRoom({
                        key: activeSceneId,
                        model: activeSceneModel,
                        entity: glbEntity,
                        asset: initialAsset
                    });
                    refreshApartmentBounds();
                }
            }
            if (!initialFramed && (viewerHandle?.state.loaded || glbEntity)) {
                initialFramed = true;
                applyStudioOrbitForScene(activeSceneId, glbEntity, true);
            }
            if (isMultiRoom && !progressiveStarted && (viewerHandle?.state.loaded || glbEntity)) {
                progressiveStarted = true;
                if (isFurnished) {
                    void loadFurnitureForRoom(activeSceneId);
                }
                void loadRemainingRoomsProgressively();
            } else if (!isMultiRoom && isFurnished && (viewerHandle?.state.loaded || glbEntity)) {
                void loadFurnitureForRoom(activeSceneId);
            }
        };

        firstFrameHandle = viewerHandle.events.once('firstFrame', finalizeInitialRoom);
        loadedChangedHandle = viewerHandle.events.on('loaded:changed', (loaded: boolean) => {
            if (loaded) finalizeInitialRoom();
        });

        // Context loss handling: halt pending work & present localized manual reload overlay
        cleanupContextLoss = attachContextLossListeners(
            canvas,
            () => {
                if (destroyed) return;
                contextLost = true;
                navigationRequestId++;
                app.autoRender = false;
                app.renderNextFrame = false;
                hud.setRoomLoading(false);
                hud.showContextLostOverlay({
                    isStandalonePreview,
                    onReload: () => {
                        if (typeof window !== 'undefined') {
                            window.location.reload();
                        }
                    },
                    onReloadEmpty: () => {
                        if (typeof window !== 'undefined') {
                            window.location.replace(buildReloadEmptyUrl(currentUrl));
                        }
                    }
                });
            },
            undefined,
            () => {
                abortAllPendingFurnitureLoads();
                furnitureCache?.disposeAll();
            }
        );

        // Track active camera entity for HUD 3D hotspot projection
        const cameraEntity = app.root.findByName('camera');
        if (cameraEntity) {
            hud.setCameraEntity(cameraEntity);
        }

        // Update 3D hotspot projection on each render frame (MED-01: O(1) lookup inside HUD)
        appUpdateHandler = () => {
            if (destroyed || contextLost) return;
            if (cameraEntity) {
                hud.updateHotspotScreenPositions(cameraEntity);
            }
        };
        app.on('update', appUpdateHandler);
    } catch (err: unknown) {
        console.error('[RealEstate3D] Error creating viewer:', err);
        const msg = err instanceof Error ? err.message : 'خطأ غير معروف';
        hud.showFallbackCard(`تعذر تشغيل المشهد ثلاثي الأبعاد: ${msg}`);
    }

    // Switch rooms: smooth 0.8s fly-to in MultiRoom mode; memory-safe disposal in SingleScan mode
    async function switchRoom(roomId: string, targetPose?: { position: number[]; lookAt: number[] }) {
        if (!viewerHandle || destroyed || contextLost) return;
        const nextModel = scenesByKey.get(roomId);
        if (!nextModel) return;

        const requestId = ++navigationRequestId;

        if (isMultiRoom) {
            if (isMobile && roomId !== activeSceneId) {
                abortRoomFurnitureLoad(activeSceneId);
            }
            const resident = touchResidentRoom(roomId);
            if (resident) {
                activeSceneId = roomId;
                hud.setRoomLoading(false);
                hud.setActiveScene(roomId);
                const pose = resolvePoseForRoom(roomId, resident.entity, targetPose);
                if (pose) {
                    moveCameraToPose(pose, false);
                }
                if (isFurnished) {
                    void loadFurnitureForRoom(roomId);
                }
                viewerHandle.app.renderNextFrame = true;
                return;
            }

            roomLatestRequestId.set(roomId, requestId);
            hud.setRoomLoading(true, nextModel.displayLabel || nextModel.label);

            const loaded = downloadAndMountRoom
                ? await downloadAndMountRoom(nextModel, roomId, requestId, false)
                : null;

            // Latest-request camera cancellation: ignore stale navigation completions
            if (destroyed || contextLost || requestId !== navigationRequestId) {
                return;
            }

            if (!loaded) {
                // Preserve the active room on failure
                hud.setActiveScene(activeSceneId);
                hud.setLoadingError('تعذر تحميل الغرفة. تم الإبقاء على الغرفة الحالية.');
                return;
            }

            activeSceneId = roomId;
            touchResidentRoom(roomId);
            hud.setRoomLoading(false);
            hud.setActiveScene(roomId);

            const pose = resolvePoseForRoom(roomId, loaded.entity, targetPose);
            if (pose) {
                moveCameraToPose(pose, false);
            }
            if (isFurnished) {
                void loadFurnitureForRoom(roomId);
            }
            viewerHandle.app.renderNextFrame = true;
            return;
        }

        if (roomId === activeSceneId) return;

        const previousSceneId = activeSceneId;
        const app = viewerHandle.app;

        // Legacy SingleScan path: destroy previous room's WebGL2 buffers & assets before loading next room
        try {
            cleanupRoomFurniture(previousSceneId);
            hud.setRoomLoading(true, nextModel.displayLabel || nextModel.label);
            if (currentGsplatAsset) {
                disposeAssetOnce(app, currentGsplatAsset);
                currentGsplatAsset = null;
            }
            if (currentGsplatEntity) {
                disposeOwnedRoomEntity(app, currentGsplatEntity);
                currentGsplatEntity = null;
            }
            disposeRoomEntities(app);

            if (isGlbUrl(nextModel.signedModelUrl)) {
                const glbFilename = extractFilename(nextModel.signedModelUrl, 'scene.glb');
                const freshUrl = await resolveFreshModelUrl(roomId, nextModel, false);
                const { entity, asset } = await loadGlbEntity(
                    app,
                    freshUrl,
                    glbFilename,
                    undefined,
                    () => destroyed || contextLost || requestId !== navigationRequestId
                );
                if (destroyed || contextLost || requestId !== navigationRequestId) {
                    disposeOwnedRoomEntity(app, entity, asset);
                    return;
                }
                claimRoomEntityOwnership(entity, roomId, asset);
                currentGsplatEntity = entity;
                currentGsplatAsset = asset;
                const sceneItem = sceneItemsByKey.get(roomId);
                if (sceneItem?.floorEulerDeg && sceneItem.floorEulerDeg.length >= 3) {
                    entity.setLocalEulerAngles(
                        sceneItem.floorEulerDeg[0],
                        sceneItem.floorEulerDeg[1],
                        sceneItem.floorEulerDeg[2]
                    );
                }
                applyLocalCropBoundsToEntity(entity, sceneItem?.cropBounds ?? null);
            } else {
                const freshUrl = await resolveFreshModelUrl(roomId, nextModel, false);
                const rawName = extractFilename(freshUrl, 'scene.sog');
                const filename =
                    rawName.toLowerCase().endsWith('.ply') || rawName.toLowerCase().endsWith('.sog')
                        ? rawName
                        : 'scene.sog';
                const newAsset = new Asset(filename, 'gsplat', {
                    url: freshUrl,
                    filename
                });

                await new Promise<void>((resolve, reject) => {
                    newAsset.on('load', () => {
                        if (destroyed || contextLost || requestId !== navigationRequestId) {
                            disposeAssetOnce(app, newAsset);
                            resolve();
                            return;
                        }
                        const entity = new Entity('gsplat', app);
                        entity.setLocalEulerAngles(0, 0, 180);
                        entity.addComponent('gsplat', {
                            unified: true,
                            asset: newAsset
                        });
                        app.root.addChild(entity);
                        currentGsplatEntity = entity;
                        currentGsplatAsset = newAsset;
                        resolve();
                    });
                    newAsset.on('error', (e) => {
                        disposeAssetOnce(app, newAsset);
                        reject(e);
                    });
                    app.assets.add(newAsset);
                    app.assets.load(newAsset);
                });
            }

            if (destroyed || contextLost || requestId !== navigationRequestId) {
                return;
            }

            activeSceneId = roomId;
            hud.setRoomLoading(false);
            hud.setActiveScene(roomId);

            if (isFurnished) {
                void loadFurnitureForRoom(roomId);
            }

            if (targetPose?.position?.length >= 3 && targetPose?.lookAt?.length >= 3) {
                moveCameraToPose(
                    {
                        position: targetPose.position,
                        target: targetPose.lookAt,
                        fov: adaptFovForViewport(50, getViewportAspect())
                    },
                    false
                );
            } else {
                applyStudioOrbitForScene(roomId, currentGsplatEntity, false);
            }

            app.renderNextFrame = true;
        } catch (err: unknown) {
            console.error('[RealEstate3D] Failed to switch room:', err);
            if (!destroyed && !contextLost && requestId === navigationRequestId) {
                activeSceneId = previousSceneId;
                hud.setActiveScene(previousSceneId);
                hud.setLoadingError('تعذر تحميل الغرفة.');
            }
        }
    }

    const destroy = () => {
        if (destroyed) return;
        destroyed = true;
        navigationRequestId++;

        if (firstFrameHandle) {
            firstFrameHandle.off();
            firstFrameHandle = null;
        }
        if (loadedChangedHandle) {
            loadedChangedHandle.off();
            loadedChangedHandle = null;
        }
        if (cleanupContextMenu) {
            cleanupContextMenu();
            cleanupContextMenu = null;
        }
        if (cleanupContextLoss) {
            cleanupContextLoss();
            cleanupContextLoss = null;
        }
        if (viewerHandle) {
            const app = viewerHandle.app;
            if (appUpdateHandler) {
                app.off('update', appUpdateHandler);
                appUpdateHandler = null;
            }
            for (const key of Array.from(roomFurnitureMounts.keys())) {
                cleanupRoomFurniture(key);
            }
            furnitureCache?.disposeAll();
            furnitureCache = null;
            if (furnitureKeyLight) {
                furnitureKeyLight.remove();
                furnitureKeyLight.destroy();
                furnitureKeyLight = null;
            }
            for (const room of loadedRooms.values()) {
                disposeOwnedRoomEntity(app, room.entity, room.asset);
            }
            loadedRooms.clear();
            pendingRoomLoads.clear();
            roomLatestRequestId.clear();

            if (currentGsplatAsset) {
                disposeAssetOnce(app, currentGsplatAsset);
                currentGsplatAsset = null;
            }
            if (currentGsplatEntity) {
                disposeOwnedRoomEntity(app, currentGsplatEntity);
                currentGsplatEntity = null;
            }

            viewerHandle.destroy();
            viewerHandle = null;
        } else {
            for (const key of Array.from(roomFurnitureMounts.keys())) {
                cleanupRoomFurniture(key);
            }
            furnitureCache?.disposeAll();
            furnitureCache = null;
            loadedRooms.clear();
            pendingRoomLoads.clear();
            roomLatestRequestId.clear();
        }
        hud.destroy();
    };

    return {
        viewer: viewerHandle,
        hud,
        property,
        activeSceneId,
        switchRoom,
        setFurnished,
        destroy
    };
}

export { FurnitureAssetCache } from './furniture-cache';
export { clampPointToBox } from '../camera-manager';
export {
    applyLocalCropBoundsToEntity,
    applyTransformToEntity,
    computeLocalCropPlanes,
    computeOrbitPoseForBound,
    computeUnifiedBoundingBox,
    runBoundedConcurrency
} from './glb-utils';
