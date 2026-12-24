import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it, mock } from 'node:test';

import { BoundingBox, Entity, Mat4, Vec3 } from 'playcanvas';

import {
    FurnitureAssetCache,
    applyTransformToEntity,
    buildPropertyIndexMaps,
    buildReloadEmptyUrl,
    buildWhatsAppInquiryUrl,
    clampPointToBox,
    computeBrandTokens,
    computeLocalCropPlanes,
    computeOrbitPoseForBound,
    escapeHtml,
    extractPreviewPropertyId,
    fetchPropertyAssemblyPreview,
    fetchPublicShare,
    getStatusRibbonInfo,
    groupStagedFurnitureByRoom,
    loadRealEstateBootstrap,
    normalizePropertyPayload,
    normalizeRoomTransform,
    normalizeRoomsToScenes,
    normalizeSceneConfig,
    renewPropertyShareOrPreview,
    runBoundedConcurrency,
    shouldShowFurnishedToggle,
    shouldStartEmptyFromUrl
} from '../dist/realestate.js';

describe('RealEstate3D Multi-Room Assembly Engine', () => {
    it('normalizes multi-room PublicRoomDto transforms, local cropBounds, spawnPose, and hotspots', () => {
        const rawShare = {
            propertyId: 'prop-1',
            title: 'شقة بالتجمع',
            district: 'التجمع الخامس',
            city: 'القاهرة',
            listingType: 'Sale',
            price: 3500000,
            currency: 'EGP',
            areaSqm: 160,
            floorNumber: 2,
            roomsCount: 3,
            bathroomsCount: 2,
            finishingType: 'SuperLux',
            dollhouseSupported: true,
            assemblyMode: 'MultiRoom',
            defaultInstanceId: 'inst-living',
            eyeHeightMeters: 1.65,
            officeContactName: 'مكتب النخبة',
            officeContactPhone: '+201011223344',
            rooms: [
                {
                    instanceId: 'inst-living',
                    sourceScanId: 'scan-1',
                    roomId: 'room-1',
                    roomLabel: 'الريسبشن',
                    sortOrder: 0,
                    modelUrl: 'https://r2.example.com/scan1/room1.glb',
                    gaussianCount: 320000,
                    transform: { position: [0, 0, 0], rotationEulerDeg: [0, 90, 0], scale: 1.05 },
                    cropBounds: [-4, 4, -1, 3, -5, 5],
                    spawnPose: { position: [0, 1.6, 2], target: [0, 1.5, 0], fov: 55 },
                    hotspots: [
                        {
                            id: 'hs-1',
                            label: 'المطبخ',
                            position: [2.2, 1.4, -0.5],
                            targetInstanceId: 'inst-kitchen',
                            targetPose: { position: [4, 1.6, 1], target: [4, 1.5, -1], fov: 50 }
                        }
                    ]
                },
                {
                    instanceId: 'inst-kitchen',
                    sourceScanId: 'scan-2',
                    roomId: 'room-1', // Duplicate roomId across sessions, disambiguated by instanceId
                    roomLabel: 'المطبخ',
                    sortOrder: 1,
                    modelUrl: 'https://r2.example.com/scan2/room1.glb',
                    gaussianCount: 180000,
                    transform: { position: [4.5, 0, 0], rotationEulerDeg: [0, 0, 0], scale: 1 },
                    cropBounds: [-3, 3, -1, 3, -3, 3],
                    spawnPose: { position: [4.5, 1.6, 1.5], target: [4.5, 1.5, 0], fov: 50 },
                    hotspots: []
                }
            ],
            sceneConfig: null
        };

        const normalized = normalizePropertyPayload(rawShare);
        assert.strictEqual(normalized.assemblyMode, 'MultiRoom');
        assert.strictEqual(normalized.scenes.length, 2);
        assert.strictEqual(normalized.scenes[0].instanceId, 'inst-living');
        assert.strictEqual(normalized.scenes[1].instanceId, 'inst-kitchen');
        assert.deepStrictEqual(normalized.scenes[0].transform, {
            position: [0, 0, 0],
            rotationEulerDeg: [0, 90, 0],
            scale: 1.05
        });
        assert.deepStrictEqual(normalized.scenes[0].cropBounds, {
            min: [-4, -1, -5],
            max: [4, 3, 5]
        });
        assert.deepStrictEqual(normalized.scenes[0].spawnPose, {
            position: [0, 1.6, 2],
            lookAt: [0, 1.5, 0],
            fov: 55
        });

        // MED-01 O(1) Map indexing by instanceId
        assert.ok(normalized.scenesByKey instanceof Map);
        assert.ok(normalized.sceneItemsByKey instanceof Map);
        assert.strictEqual(normalized.scenesByKey.get('inst-kitchen')?.sourceScanId, 'scan-2');
        assert.strictEqual(
            normalized.sceneItemsByKey.get('inst-living')?.hotspots?.[0]?.targetInstanceId,
            'inst-kitchen'
        );
        assert.strictEqual(normalized.sceneConfig.defaultSceneId, 'inst-living');
    });

    it('synthesizes SceneConfigurationDto from normalizeRoomsToScenes & buildPropertyIndexMaps', () => {
        const scenes = normalizeRoomsToScenes([
            {
                instanceId: 'a1',
                roomId: 'r1',
                displayLabel: 'غرفة 1',
                signedModelUrl: 'https://r2.example.com/a1.glb',
                visible: true
            },
            {
                instanceId: 'a2',
                roomId: 'r1',
                displayLabel: 'مخفية',
                signedModelUrl: 'https://r2.example.com/a2.glb',
                visible: false
            }
        ]);
        assert.strictEqual(scenes.length, 1);
        const cfg = normalizeSceneConfig(null, scenes, 'a1', 1.7);
        assert.strictEqual(cfg.defaultSceneId, 'a1');
        assert.strictEqual(cfg.eyeHeightMeters, 1.7);
        const maps = buildPropertyIndexMaps({
            propertyId: 'p',
            title: 't',
            district: '',
            city: '',
            listingType: 'Sale',
            price: 0,
            currency: 'EGP',
            areaSqm: 0,
            floorNumber: 0,
            roomsCount: 1,
            bathroomsCount: 1,
            finishingType: '',
            officeContactName: '',
            officeContactPhone: '',
            captureMode: 'RoomByRoom',
            dollhouseSupported: true,
            scenes,
            sceneConfig: cfg
        });
        assert.strictEqual(maps.scenesByKey.get('a1')?.displayLabel, 'غرفة 1');
        assert.strictEqual(maps.sceneItemsByKey.get('a1')?.label, 'غرفة 1');
    });

    it('fetches authenticated property assembly preview from /api/v1/properties/{id}/assembly', async () => {
        const url = new URL(
            'https://app.test/viewer.html?previewPropertyId=prop-99&apiBaseUrl=https://orcaz.runasp.net#jwt=tok_99'
        );
        assert.strictEqual(extractPreviewPropertyId(url), 'prop-99');

        let seenAuth = '';
        global.fetch = mock.fn(async (reqUrl, opts) => {
            seenAuth = opts?.headers?.Authorization || '';
            assert.strictEqual(reqUrl, 'https://orcaz.runasp.net/api/v1/properties/prop-99/assembly');
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    propertyId: 'prop-99',
                    propertyTitle: 'شقة المعاينة',
                    district: 'المعادي',
                    city: 'القاهرة',
                    assembly: {
                        propertyId: 'prop-99',
                        status: 'Draft',
                        version: 3,
                        defaultInstanceId: 'inst-1',
                        eyeHeightMeters: 1.6,
                        rooms: [
                            {
                                instanceId: 'inst-1',
                                sourceScanId: 's1',
                                roomId: 'r1',
                                displayLabel: 'الصالة',
                                sortOrder: 0,
                                signedModelUrl: 'https://r2.example.com/r1.glb',
                                transform: { position: [1, 0, 2], rotationEulerDeg: [0, 45, 0], scale: 1 },
                                cropBounds: [-5, 5, -2, 4, -5, 5],
                                spawnPose: { position: [1, 1.6, 5], target: [1, 1.5, 2], fov: 50 },
                                hotspots: [],
                                visible: true
                            }
                        ]
                    }
                })
            };
        });

        const prevWindow = global.window;
        global.window = {
            parent: null,
            location: { href: url.href },
            history: { state: null, replaceState: () => undefined },
            FlutterBridge: { getJwtToken: async () => 'tok_99' }
        };
        global.window.parent = global.window;
        let result;
        try {
            result = await loadRealEstateBootstrap(url);
        } finally {
            if (prevWindow === undefined) {
                delete global.window;
            } else {
                global.window = prevWindow;
            }
        }
        assert.strictEqual(seenAuth, 'Bearer tok_99');
        assert.strictEqual(result.mode, 'preview');
        assert.strictEqual(result.property.assemblyMode, 'MultiRoom');
        assert.strictEqual(result.activeSceneId, 'inst-1');

        // Direct fetchPublicShare backward-compatibility check
        global.fetch = mock.fn(async (reqUrl) => {
            if (reqUrl.includes('/view')) return { ok: true, status: 204 };
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    propertyId: 'p-legacy',
                    title: 'Legacy',
                    assemblyMode: 'SingleScan',
                    rooms: [{ roomId: 'r1', roomLabel: 'R1', modelUrl: 'https://r2/r1.sog' }],
                    sceneConfig: {
                        defaultSceneId: 'r1',
                        eyeHeightMeters: 1.6,
                        scenes: [{ roomId: 'r1', roomLabel: 'R1' }]
                    }
                })
            };
        });
        const legacy = await fetchPublicShare('tok_leg', 'https://orcaz.runasp.net');
        assert.strictEqual(legacy.assemblyMode, 'SingleScan');

        // Direct fetchPropertyAssemblyPreview sanity
        global.fetch = mock.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ propertyId: 'prop-99', assembly: { rooms: [] } })
        }));
        const emptyAssembly = await fetchPropertyAssemblyPreview('prop-99', 'https://orcaz.runasp.net', null);
        assert.strictEqual(emptyAssembly.assemblyMode, 'MultiRoom');
        assert.strictEqual(emptyAssembly.scenes.length, 0);
    });

    it('enforces CRIT-03 bounded concurrency (<= 3 active tasks) while preserving order', async () => {
        const items = [0, 1, 2, 3, 4, 5, 6, 7];
        let active = 0;
        let peakActive = 0;

        const results = await runBoundedConcurrency(items, 3, async (item) => {
            active++;
            if (active > peakActive) peakActive = active;
            await new Promise((r) => setTimeout(r, 15 - (item % 3) * 3));
            active--;
            return item * 10;
        });

        assert.ok(peakActive <= 3, `Expected peak concurrency <= 3, got ${peakActive}`);
        assert.ok(peakActive >= 2, `Expected concurrent execution, got peak ${peakActive}`);
        assert.deepStrictEqual(results, [0, 10, 20, 30, 40, 50, 60, 70]);
    });

    it('transforms local-space 6-DOF crop planes accurately under 90-deg yaw rotation and translation', () => {
        // Local bounds: x in [-2, 3], y in [0, 4], z in [-1, 1]
        const localBounds = [-2, 3, 0, 4, -1, 1];
        const worldMat = new Mat4();
        // Rotate +90 deg around Y (local +X maps to world -Z, local +Z maps to world +X), translate by (10, 0, 5)
        const rotMat = new Mat4().setFromAxisAngle(Vec3.UP, 90);
        worldMat.setTranslate(10, 0, 5);
        worldMat.mul2(worldMat, rotMat);

        const planes = computeLocalCropPlanes(worldMat, localBounds);
        assert.strictEqual(planes.length, 6);

        // Local point (0, 2, 0) -> world (10, 2, 5) must be strictly inside all 6 planes
        const insideWorld = new Vec3(10, 2, 5);
        for (const p of planes) {
            assert.ok(
                p.normal.dot(insideWorld) + p.distance > 0,
                `Expected center point to be inside plane, got signed dist ${p.normal.dot(insideWorld) + p.distance}`
            );
        }

        // Local X = 2.5 (inside [-2, 3]) -> rotated +90 deg around Y is world (10, 2, 5 - 2.5) = (10, 2, 2.5) -> INSIDE
        const insideLocalX = new Vec3(10, 2, 2.5);
        for (const p of planes) {
            assert.ok(p.normal.dot(insideLocalX) + p.distance > 0);
        }

        // Local X = 3.5 (outside maxX = 3) -> world (10, 2, 1.5) -> OUTSIDE
        const outsideLocalX = new Vec3(10, 2, 1.5);
        const minSignedDist = Math.min(...planes.map((p) => p.normal.dot(outsideLocalX) + p.distance));
        assert.ok(minSignedDist < 0, `Expected outsideLocalX to be clipped, minSignedDist=${minSignedDist}`);
    });

    it('clamps camera position softly within apartment bounding box (clampPointToBox)', () => {
        const inside = new Vec3(1.5, 2.0, -0.5);
        const wasInsideClamped = clampPointToBox(inside, -5, 0, -5, 5, 4, 5);
        assert.strictEqual(wasInsideClamped, false);
        assert.deepStrictEqual([inside.x, inside.y, inside.z], [1.5, 2.0, -0.5]);

        const outside = new Vec3(-9.5, 8.2, 12.0);
        const wasOutsideClamped = clampPointToBox(outside, -5, 0, -5, 5, 4, 5);
        assert.strictEqual(wasOutsideClamped, true);
        assert.deepStrictEqual([outside.x, outside.y, outside.z], [-5, 4, 5]);
    });

    it('frames rooms comfortably on portrait mobile as well as desktop (computeOrbitPoseForBound)', () => {
        const roomBox = new BoundingBox(new Vec3(0, 1.5, 0), new Vec3(3, 1.5, 3));
        const desktopPose = computeOrbitPoseForBound(roomBox, 16 / 9);
        const mobilePose = computeOrbitPoseForBound(roomBox, 9 / 20);
        assert.ok(desktopPose && mobilePose);

        const desktopDist = new Vec3(...desktopPose.position).distance(new Vec3(...desktopPose.target));
        const mobileDist = new Vec3(...mobilePose.position).distance(new Vec3(...mobilePose.target));
        assert.strictEqual(desktopPose.fov, 50);
        assert.ok(mobilePose.fov >= 70, `Expected mobile portrait fov >= 70, got ${mobilePose.fov}`);
        assert.ok(
            mobileDist >= desktopDist && mobileDist <= desktopDist * 1.6,
            `Expected mobileDist (${mobileDist}) in [desktopDist (${desktopDist}), ${desktopDist * 1.6}]`
        );
    });

    it('normalizes and applies non-uniform scaleAxes with legacy scalar scale fallback', () => {
        const withAxes = normalizeRoomTransform({
            position: [1, 0, -2],
            rotationEulerDeg: [0, 90, 0],
            scale: 1.5,
            scaleAxes: [2.0, 1.0, 1.5]
        });
        assert.deepStrictEqual(withAxes, {
            position: [1, 0, -2],
            rotationEulerDeg: [0, 90, 0],
            scale: 1.5,
            scaleAxes: [2.0, 1.0, 1.5]
        });

        const legacyOnly = normalizeRoomTransform({
            position: [0, 0, 0],
            rotationEulerDeg: [0, 0, 0],
            scale: 1.25,
            scaleAxes: null
        });
        assert.deepStrictEqual(legacyOnly, {
            position: [0, 0, 0],
            rotationEulerDeg: [0, 0, 0],
            scale: 1.25
        });

        const entity = new Entity('room-test');
        applyTransformToEntity(entity, withAxes);
        const s1 = entity.getLocalScale();
        assert.deepStrictEqual([s1.x, s1.y, s1.z], [2.0, 1.0, 1.5]);

        applyTransformToEntity(entity, legacyOnly);
        const s2 = entity.getLocalScale();
        assert.deepStrictEqual([s2.x, s2.y, s2.z], [1.25, 1.25, 1.25]);
    });

    it('normalizes listingStatus, branding, stagedFurniture Map<roomInstanceId, ...>, and renews furniture URLs', async () => {
        const normalized = normalizePropertyPayload({
            propertyId: 'prop-b',
            title: 'فيلا النرجس',
            listingStatus: 'Reserved',
            branding: {
                displayName: 'شركة النيل العقارية',
                logoUrl: 'https://r2.example.com/logo.webp',
                primaryColor: '#0F766E',
                accentColor: 'invalid-hex',
                whatsAppNumber: '+201001234567'
            },
            rooms: [
                {
                    instanceId: 'room-a',
                    roomId: 'r1',
                    roomLabel: 'الريسبشن',
                    signedModelUrl: 'https://r2.example.com/room-a.glb'
                },
                {
                    instanceId: 'room-b',
                    roomId: 'r2',
                    roomLabel: 'المعيشة',
                    signedModelUrl: 'https://r2.example.com/room-b.glb'
                }
            ],
            stagedFurniture: [
                {
                    instanceId: 'furn-1',
                    furnitureAssetId: 'asset-sofa',
                    roomInstanceId: 'room-a',
                    transform: { position: [1, 0, 2], rotationEulerDeg: [0, 90, 0], scale: 1 },
                    label: 'كنبة',
                    dimensionsMeters: { width: 2.2, depth: 0.95, height: 0.85 },
                    signedModelUrl: 'https://r2.example.com/sofa-old.glb'
                },
                {
                    instanceId: 'furn-2',
                    furnitureAssetId: 'asset-chair',
                    roomInstanceId: 'room-a',
                    transform: { position: [2, 0, 2], rotationEulerDeg: [0, 0, 0], scale: 1 },
                    signedModelUrl: 'https://r2.example.com/chair-old.glb'
                },
                {
                    instanceId: 'furn-3',
                    furnitureAssetId: 'asset-sofa',
                    roomInstanceId: 'room-b',
                    transform: { position: [5, 0, 1], rotationEulerDeg: [0, 180, 0], scale: 1 },
                    signedModelUrl: 'https://r2.example.com/sofa-old.glb'
                }
            ]
        });

        assert.strictEqual(normalized.listingStatus, 'Reserved');
        assert.deepStrictEqual(normalized.branding, {
            displayName: 'شركة النيل العقارية',
            logoUrl: 'https://r2.example.com/logo.webp',
            primaryColor: '#0F766E',
            accentColor: null,
            whatsAppNumber: '+201001234567'
        });
        assert.strictEqual(normalized.stagedFurniture?.length, 3);
        assert.deepStrictEqual(normalized.stagedFurniture[0]?.dimensionsMeters, {
            width: 2.2,
            depth: 0.95,
            height: 0.85
        });
        assert.ok(normalized.stagedFurnitureByRoom instanceof Map);
        assert.strictEqual(normalized.stagedFurnitureByRoom.get('room-a')?.length, 2);
        assert.strictEqual(normalized.stagedFurnitureByRoom.get('room-b')?.length, 1);

        const regrouped = groupStagedFurnitureByRoom(normalized.stagedFurniture);
        assert.strictEqual(regrouped.get('room-a')?.[0]?.instanceId, 'furn-1');

        // Verify renewPropertyShareOrPreview updates stagedFurniture signed URLs in-place
        global.fetch = mock.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                propertyId: 'prop-b',
                title: 'فيلا النرجس',
                rooms: [],
                stagedFurniture: [
                    {
                        instanceId: 'furn-1',
                        furnitureAssetId: 'asset-sofa',
                        roomInstanceId: 'room-a',
                        transform: { position: [1, 0, 2], rotationEulerDeg: [0, 90, 0], scale: 1 },
                        signedModelUrl: 'https://r2.example.com/sofa-fresh.glb'
                    },
                    {
                        instanceId: 'furn-2',
                        furnitureAssetId: 'asset-chair',
                        roomInstanceId: 'room-a',
                        transform: { position: [2, 0, 2], rotationEulerDeg: [0, 0, 0], scale: 1 },
                        signedModelUrl: 'https://r2.example.com/chair-fresh.glb'
                    },
                    {
                        instanceId: 'furn-3',
                        furnitureAssetId: 'asset-sofa',
                        roomInstanceId: 'room-b',
                        transform: { position: [5, 0, 1], rotationEulerDeg: [0, 180, 0], scale: 1 },
                        signedModelUrl: 'https://r2.example.com/sofa-fresh.glb'
                    }
                ]
            })
        }));

        const renewed = await renewPropertyShareOrPreview(
            normalized,
            'https://viewer-web.pages.dev/?token=tok_b'
        );
        assert.strictEqual(renewed.stagedFurniture?.[0]?.signedModelUrl, 'https://r2.example.com/sofa-fresh.glb');
        assert.strictEqual(normalized.stagedFurniture?.[0]?.signedModelUrl, 'https://r2.example.com/sofa-fresh.glb');
        assert.strictEqual(
            normalized.stagedFurnitureByRoom?.get('room-b')?.[0]?.signedModelUrl,
            'https://r2.example.com/sofa-fresh.glb'
        );
    });

    it('FurnitureAssetCache handles ref-counted sharing, in-flight eviction disposal, .catch cleanup, and 403 retry', async () => {
        const disposed = [];
        const loaded = [];
        const fakeApp = {
            assets: {
                add: () => undefined,
                remove: () => undefined,
                load: () => undefined
            }
        };

        // 1. Shared asset ref-counting: preserves while refCount > 0, disposes on refCount === 0
        const cache = new FurnitureAssetCache({
            app: fakeApp,
            loadAsset: async (assetId, url) => {
                const asset = { id: assetId, url, unload: () => undefined };
                loaded.push(asset);
                return asset;
            },
            disposeAsset: (_app, asset) => {
                disposed.push(asset.id);
            }
        });

        const a1 = await cache.acquire('sofa-1', 'https://r2.example.com/sofa.glb');
        const a2 = await cache.acquire('sofa-1', 'https://r2.example.com/sofa.glb');
        assert.strictEqual(a1, a2);
        assert.strictEqual(cache.getRefCount('sofa-1'), 2);
        assert.strictEqual(loaded.length, 1);

        cache.release('sofa-1');
        assert.strictEqual(cache.getRefCount('sofa-1'), 1);
        assert.strictEqual(disposed.length, 0);

        cache.release('sofa-1');
        assert.strictEqual(cache.getRefCount('sofa-1'), 0);
        assert.strictEqual(cache.has('sofa-1'), false);
        assert.deepStrictEqual(disposed, ['sofa-1']);

        // 2. Evicted (aborted / released) while inFlight disposes immediately on resolution
        let resolveInFlight;
        const inFlightDisposed = [];
        const cacheInFlight = new FurnitureAssetCache({
            app: fakeApp,
            loadAsset: () =>
                new Promise((resolve) => {
                    resolveInFlight = resolve;
                }),
            disposeAsset: (_app, asset) => {
                inFlightDisposed.push(asset.id);
            }
        });

        const ac = new AbortController();
        const pending = cacheInFlight.acquire('table-1', 'https://r2.example.com/table.glb', ac.signal);
        assert.strictEqual(cacheInFlight.getRefCount('table-1'), 1);
        ac.abort();
        await assert.rejects(pending, /aborted/i);
        assert.strictEqual(cacheInFlight.getRefCount('table-1'), 0);

        // Underlying load finishes after abort -> must dispose immediately and not stay cached
        resolveInFlight({ id: 'table-1', unload: () => undefined });
        await new Promise((r) => setTimeout(r, 10));
        assert.deepStrictEqual(inFlightDisposed, ['table-1']);
        assert.strictEqual(cacheInFlight.has('table-1'), false);

        // 3. Failed load does not poison cache, and 403 triggers single URL renewal retry
        let attempt = 0;
        let renewCalls = 0;
        const cacheRetry = new FurnitureAssetCache({
            app: fakeApp,
            renewUrl: async () => {
                renewCalls++;
                return 'https://r2.example.com/lamp-renewed.glb';
            },
            loadAsset: async (assetId, url) => {
                attempt++;
                if (attempt === 1) throw new Error('HTTP 500 temporary');
                if (attempt === 2) throw new Error('HTTP 403 Forbidden');
                return { id: assetId, url, unload: () => undefined };
            }
        });

        await assert.rejects(cacheRetry.acquire('lamp-1', 'https://r2.example.com/lamp.glb'), /500/);
        assert.strictEqual(cacheRetry.has('lamp-1'), false);

        const recovered = await cacheRetry.acquire('lamp-1', 'https://r2.example.com/lamp.glb');
        assert.strictEqual(renewCalls, 1);
        assert.strictEqual(recovered.url, 'https://r2.example.com/lamp-renewed.glb');
    });

    it('computes WCAG AA brand contrast tokens, conditional Empty/Furnished toggle, status ribbon, and Reload Empty URL', () => {
        const darkBrand = computeBrandTokens({
            displayName: 'Nile',
            primaryColor: '#0F766E',
            accentColor: '#F59E0B'
        });
        assert.strictEqual(darkBrand.primary, '#0F766E');
        assert.strictEqual(darkBrand.brandAccent, '#F59E0B');
        assert.strictEqual(darkBrand.brandPrimaryContrast, '#ffffff');

        const brightBrand = computeBrandTokens({
            displayName: 'Emerald',
            primaryColor: '#10B981',
            accentColor: '#38BDF8'
        });
        assert.strictEqual(brightBrand.brandPrimaryContrast, '#0f172a');

        const emptyProp = normalizePropertyPayload({ propertyId: 'p1', rooms: [], stagedFurniture: [] });
        assert.strictEqual(shouldShowFurnishedToggle(emptyProp), false);
        assert.strictEqual(getStatusRibbonInfo(emptyProp), null);

        const stagedProp = normalizePropertyPayload({
            propertyId: 'p2',
            listingStatus: 'Sold',
            rooms: [],
            stagedFurniture: [
                {
                    instanceId: 'f1',
                    furnitureAssetId: 'a1',
                    roomInstanceId: 'r1',
                    signedModelUrl: 'https://r2.example.com/a1.glb'
                }
            ]
        });
        assert.strictEqual(shouldShowFurnishedToggle(stagedProp), true);
        assert.strictEqual(getStatusRibbonInfo(stagedProp)?.status, 'Sold');

        assert.strictEqual(buildWhatsAppInquiryUrl('', 'شقة'), null);
        assert.strictEqual(buildWhatsAppInquiryUrl(null, 'شقة'), null);
        const wa = buildWhatsAppInquiryUrl('+201001234567', 'شقة النرجس');
        assert.ok(wa?.startsWith('https://wa.me/201001234567?text='));

        const reloadEmptyUrl = buildReloadEmptyUrl('https://viewer-web.pages.dev/?token=abc');
        assert.strictEqual(reloadEmptyUrl, 'https://viewer-web.pages.dev/?token=abc&furnished=0');
        assert.strictEqual(shouldStartEmptyFromUrl(reloadEmptyUrl), true);
        assert.strictEqual(shouldStartEmptyFromUrl('https://viewer-web.pages.dev/?token=abc'), false);
    });

    it('escapes XSS payloads, localizes status ribbons (AR/EN), and contains zero emojis in hud.ts', () => {
        const escaped = escapeHtml('<img src=x onerror="alert(1)">&\'');
        assert.strictEqual(escaped, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;');

        const reservedProp = normalizePropertyPayload({ propertyId: 'p-res', listingStatus: 'Reserved', rooms: [] });
        assert.strictEqual(getStatusRibbonInfo(reservedProp)?.shortLabel, 'محجوز');
        assert.strictEqual(getStatusRibbonInfo(reservedProp, 'en')?.shortLabel, 'Reserved');
        assert.strictEqual(getStatusRibbonInfo(reservedProp, 'en')?.label, 'Currently Reserved');

        const soldProp = normalizePropertyPayload({ propertyId: 'p-sold', listingStatus: 'Sold', rooms: [] });
        assert.strictEqual(getStatusRibbonInfo(soldProp, 'en')?.shortLabel, 'Sold');

        const rentedProp = normalizePropertyPayload({ propertyId: 'p-rent', listingStatus: 'Rented', rooms: [] });
        assert.strictEqual(getStatusRibbonInfo(rentedProp, 'en')?.shortLabel, 'Rented');

        const hudSource = fs.readFileSync(new URL('../src/realestate/hud.ts', import.meta.url), 'utf8');
        const emojiMatches = hudSource.match(/\p{Extended_Pictographic}/gu) || [];
        assert.deepStrictEqual(emojiMatches, [], `Unexpected emojis in hud.ts: ${emojiMatches.join(', ')}`);
        assert.ok(hudSource.includes('إعادة التحميل بدون أثاث (Reload Empty)'));
    });
});
