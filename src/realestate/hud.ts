import type { GraphNode } from 'playcanvas';
import { Vec3 } from 'playcanvas';

import type { ListingStatus, PropertyBrandingDto, PropertyPublicShareDto, SceneItemDto, SceneModelDto } from './types';
import { buildReloadEmptyUrl } from './webgl';

export interface RealEstateHUDCallbacks {
    onSelectRoom: (roomId: string) => void;
    onResetCamera?: () => void;
    onHotspotClicked: (targetSceneId: string, targetPose?: { position: number[]; lookAt: number[] }) => void;
    onToggleFurnished?: (furnished: boolean) => void;
    initialFurnished?: boolean;
}

export interface BrandThemeTokens {
    primary: string;
    primaryHover: string;
    brandAccent: string;
    brandPrimaryContrast: '#ffffff' | '#0f172a';
}

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const DEFAULT_PRIMARY_COLOR = '#10b981';
const DEFAULT_ACCENT_COLOR = '#38bdf8';

const parseHexRgb = (hex: string): [number, number, number] => {
    const clean = hex.slice(1);
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16)
    ];
};

const toLinearSrgb = (c255: number): number => {
    const s = c255 / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

const relativeLuminance = (hex: string): number => {
    const [r, g, b] = parseHexRgb(hex);
    return 0.2126 * toLinearSrgb(r) + 0.7152 * toLinearSrgb(g) + 0.0722 * toLinearSrgb(b);
};

const DARK_CONTRAST_LUMINANCE = relativeLuminance('#0f172a');

const darkenHexColor = (hex: string, factor = 0.14): string => {
    const [r, g, b] = parseHexRgb(hex);
    const scale = Math.max(0, Math.min(1, 1 - factor));
    const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n * scale))).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
};

export const computeBrandTokens = (branding?: PropertyBrandingDto | null): BrandThemeTokens => {
    const primary = branding?.primaryColor && HEX_COLOR_RE.test(branding.primaryColor)
        ? branding.primaryColor
        : DEFAULT_PRIMARY_COLOR;
    const brandAccent = branding?.accentColor && HEX_COLOR_RE.test(branding.accentColor)
        ? branding.accentColor
        : DEFAULT_ACCENT_COLOR;
    const lum = relativeLuminance(primary);
    const contrastWhite = 1.05 / (lum + 0.05);
    const contrastDark = (lum + 0.05) / (DARK_CONTRAST_LUMINANCE + 0.05);
    const brandPrimaryContrast: '#ffffff' | '#0f172a' = contrastWhite >= contrastDark ? '#ffffff' : '#0f172a';
    return {
        primary,
        primaryHover: darkenHexColor(primary, 0.14),
        brandAccent,
        brandPrimaryContrast
    };
};

export const applyBrandingTheme = (
    branding?: PropertyBrandingDto | null,
    targetEl?: HTMLElement | null
): BrandThemeTokens => {
    const tokens = computeBrandTokens(branding);
    const applyTo = (el: HTMLElement | null | undefined) => {
        if (!el?.style) return;
        el.style.setProperty('--primary', tokens.primary);
        el.style.setProperty('--primary-hover', tokens.primaryHover);
        el.style.setProperty('--brand-accent', tokens.brandAccent);
        el.style.setProperty('--brand-primary-contrast', tokens.brandPrimaryContrast);
    };
    if (typeof document !== 'undefined') {
        applyTo(document.documentElement);
    }
    applyTo(targetEl);
    return tokens;
};

export const shouldShowFurnishedToggle = (property: PropertyPublicShareDto): boolean => {
    return Array.isArray(property.stagedFurniture) && property.stagedFurniture.length > 0;
};

export interface StatusRibbonInfo {
    status: Exclude<ListingStatus, 'Available'>;
    label: string;
    shortLabel: string;
}

export const getStatusRibbonInfo = (property: PropertyPublicShareDto): StatusRibbonInfo | null => {
    switch (property.listingStatus) {
        case 'Reserved':
            return { status: 'Reserved', label: 'العقار محجوز حالياً — Reserved', shortLabel: 'محجوز' };
        case 'Sold':
            return { status: 'Sold', label: 'تم البيع — Sold', shortLabel: 'تم البيع' };
        case 'Rented':
            return { status: 'Rented', label: 'تم التأجير — Rented', shortLabel: 'تم التأجير' };
        default:
            return null;
    }
};

export const buildWhatsAppInquiryUrl = (
    whatsAppNumber: string | null | undefined,
    propertyTitle: string
): string | null => {
    if (typeof whatsAppNumber !== 'string') return null;
    const trimmed = whatsAppNumber.trim();
    if (!trimmed) return null;
    const digits = trimmed.replace(/[^\d]/g, '');
    if (!digits) return null;
    const text = encodeURIComponent(`مرحباً، أستفسر عن عقارات مشابهة لـ: ${propertyTitle || 'العقار'}`);
    return `https://wa.me/${digits}?text=${text}`;
};

const isSafeImageUrl = (url: string | null | undefined): string | null => {
    if (typeof url !== 'string' || !url.trim()) return null;
    try {
        const parsed = new URL(url.trim());
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
    } catch {
        return null;
    }
};

const escapeHtml = (value: unknown): string => {
    const str = value == null ? '' : String(value);
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

const tmpWorldVec = new Vec3();

export class RealEstateHUD {
    private container: HTMLElement;
    private property: PropertyPublicShareDto;
    private activeSceneId: string;
    private callbacks: RealEstateHUDCallbacks;
    private rootElement: HTMLElement | null = null;
    private hotspotElements = new Map<string, HTMLElement>();
    private sceneItemsByKey = new Map<string, SceneItemDto>();
    private scenesByKey = new Map<string, SceneModelDto>();
    private pillElements = new Map<string, HTMLElement>();
    private listenerAbort: AbortController | null = null;
    private hotspotAbort: AbortController | null = null;
    private bgLoaded = 0;
    private bgTotal = 0;
    private roomLoadingActive = false;
    private furnishedActive = false;
    private errorTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        container: HTMLElement,
        property: PropertyPublicShareDto,
        initialSceneId: string,
        callbacks: RealEstateHUDCallbacks
    ) {
        this.container = container;
        this.property = property;
        this.activeSceneId = initialSceneId;
        this.callbacks = callbacks;
        this.furnishedActive = callbacks.initialFurnished ?? shouldShowFurnishedToggle(property);
        this.rebuildIndexMaps();
        this.render();
    }

    private rebuildIndexMaps() {
        this.sceneItemsByKey.clear();
        this.scenesByKey.clear();

        if (this.property.sceneItemsByKey) {
            for (const [k, v] of this.property.sceneItemsByKey) {
                this.sceneItemsByKey.set(k, v);
            }
        } else {
            for (const s of this.property.sceneConfig?.scenes || []) {
                const key = s.instanceId || s.sceneId;
                if (key) this.sceneItemsByKey.set(key, s);
                if (s.sceneId && s.sceneId !== key) this.sceneItemsByKey.set(s.sceneId, s);
            }
        }

        if (this.property.scenesByKey) {
            for (const [k, v] of this.property.scenesByKey) {
                this.scenesByKey.set(k, v);
            }
        } else {
            for (const s of this.property.scenes || []) {
                const key = s.instanceId || s.sceneId;
                if (key) this.scenesByKey.set(key, s);
                if (s.sceneId && s.sceneId !== key) this.scenesByKey.set(s.sceneId, s);
            }
        }
    }

    public setCameraEntity(_camera: unknown) {
        // Maintained for backwards compatibility with callers
    }

    public setActiveScene(sceneId: string) {
        this.activeSceneId = sceneId;
        this.updatePillActiveStates();
        this.renderHotspots();
    }

    public setFurnishedState(furnished: boolean) {
        this.furnishedActive = furnished;
        if (!this.rootElement) return;
        const buttons = this.rootElement.querySelectorAll<HTMLButtonElement>('.re-furnished-toggle .re-toggle-btn');
        buttons.forEach((btn) => {
            const isFurnishedBtn = btn.getAttribute('data-furnished') === 'true';
            const active = isFurnishedBtn === furnished;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
    }

    private renderBadge(text: string, isError = false) {
        if (!this.rootElement) return;
        const badge = this.rootElement.querySelector<HTMLElement>('.re-loading-badge');
        if (!badge) return;

        if (!text) {
            badge.style.display = 'none';
            badge.classList.remove('is-error');
            badge.textContent = '';
            return;
        }

        badge.style.display = 'inline-flex';
        badge.classList.toggle('is-error', isError);
        badge.textContent = text;
    }

    public setLoadingProgress(loaded: number, total: number) {
        this.bgLoaded = loaded;
        this.bgTotal = total;
        if (this.roomLoadingActive || !this.rootElement) return;

        if (total <= 1 || loaded >= total) {
            this.renderBadge('');
            return;
        }

        this.renderBadge(`جاري تحميل الغرف ${loaded} / ${total}...`);
    }

    public setRoomLoading(loading: boolean, roomLabel?: string, progressPercent?: number) {
        this.roomLoadingActive = loading;
        if (this.errorTimer) {
            clearTimeout(this.errorTimer);
            this.errorTimer = null;
        }
        if (!this.rootElement) return;

        if (loading) {
            const label = roomLabel ? roomLabel.trim() : 'الغرفة';
            const pct =
                typeof progressPercent === 'number' && Number.isFinite(progressPercent) && progressPercent > 0 && progressPercent < 100
                    ? ` (${Math.trunc(progressPercent)}%)`
                    : '';
            this.renderBadge(`جاري تحميل ${label}${pct}...`);
            return;
        }

        if (this.bgTotal > 1 && this.bgLoaded < this.bgTotal) {
            this.renderBadge(`جاري تحميل الغرف ${this.bgLoaded} / ${this.bgTotal}...`);
        } else {
            this.renderBadge('');
        }
    }

    public setLoadingError(message: string | null) {
        if (this.errorTimer) {
            clearTimeout(this.errorTimer);
            this.errorTimer = null;
        }
        if (!this.rootElement) return;
        if (!message) {
            this.setRoomLoading(false);
            return;
        }

        this.roomLoadingActive = false;
        this.renderBadge(message, true);
        this.errorTimer = setTimeout(() => {
            this.errorTimer = null;
            if (!this.roomLoadingActive) {
                this.setRoomLoading(false);
            }
        }, 4500);
    }

    public updateHotspotScreenPositions(
        camera: GraphNode | { camera?: { worldToScreen: (v: Vec3) => Vec3 } } | null | undefined
    ) {
        const cam = (camera as { camera?: { worldToScreen: (v: Vec3) => Vec3 } } | null | undefined)?.camera;
        if (!cam) return;
        // MED-01: O(1) Map lookup per frame instead of Array.find()
        const scene = this.getCurrentSceneItem();
        if (!scene?.hotspots) return;

        for (const hs of scene.hotspots) {
            const el = this.hotspotElements.get(hs.id);
            if (!el) continue;

            const pos = hs.position;
            tmpWorldVec.set(pos[0], pos[1], pos[2]);
            const screenVec = cam.worldToScreen(tmpWorldVec);

            if (screenVec.z > 0) {
                el.style.display = 'flex';
                el.style.left = `${screenVec.x}px`;
                el.style.top = `${screenVec.y}px`;
            } else {
                el.style.display = 'none';
            }
        }
    }

    public toggleDetailsModal(open?: boolean) {
        const modal = this.rootElement?.querySelector<HTMLElement>('.re-details-overlay');
        if (!modal) return;
        const nextOpen = open !== undefined ? open : !modal.classList.contains('is-open');
        modal.classList.toggle('is-open', nextOpen);
        modal.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
    }

    public showFallbackCard(reason: string) {
        if (!this.rootElement) return;
        let fallback = this.rootElement.querySelector<HTMLElement>('.re-fallback-overlay');
        if (!fallback) {
            fallback = document.createElement('div');
            fallback.className = 're-fallback-overlay';
            this.rootElement.appendChild(fallback);
        }

        const thumb = this.property.thumbnailUrl || '';

        fallback.innerHTML = `
            <div class="re-fallback-card" dir="rtl">
                <div class="re-fallback-header">
                    <h3>تعذر عرض المجسم ثلاثي الأبعاد</h3>
                    <p class="re-fallback-sub">${escapeHtml(reason)}</p>
                </div>
                ${thumb ? `<img class="re-fallback-img" src="${escapeHtml(thumb)}" alt="${escapeHtml(this.property.title)}" />` : ''}
                <div class="re-fallback-info">
                    <h4>${escapeHtml(this.property.title)}</h4>
                    <p><strong>المدينة:</strong> ${escapeHtml([this.property.city, this.property.district].filter(Boolean).join(' - ') || '—')}</p>
                    <p><strong>السعر المطلوب:</strong> ${this.property.price > 0 ? `${escapeHtml(this.property.price.toLocaleString())} ${escapeHtml(this.property.currency || '')}` : 'عند التواصل'}</p>
                    <p><strong>المساحة:</strong> ${this.property.areaSqm > 0 ? `${this.property.areaSqm} م²` : '—'} | <strong>الدور:</strong> ${this.formatFloor(this.property.floorNumber)}</p>
                    <p><strong>الغرف:</strong> ${this.property.roomsCount || '—'} | <strong>الحمامات:</strong> ${this.property.bathroomsCount || '—'} | <strong>التشطيب:</strong> ${escapeHtml(this.property.finishingType || '—')}</p>
                </div>
            </div>
        `;
    }

    public showContextLostOverlay(
        options: { isStandalonePreview?: boolean; onReload?: () => void; onReloadEmpty?: () => void } = {}
    ) {
        if (!this.rootElement) return;
        let fallback = this.rootElement.querySelector<HTMLElement>('.re-fallback-overlay');
        if (!fallback) {
            fallback = document.createElement('div');
            fallback.className = 're-fallback-overlay';
            this.rootElement.appendChild(fallback);
        }

        const thumb = this.property.thumbnailUrl || '';
        const previewNote = options.isStandalonePreview
            ? '<p class="re-fallback-note">ملاحظة: في وضع المعاينة المستقلة، قد يلزم إعادة فتح المعاينة من لوحة التحكم لأن رمز الجلسة لا يتم حفظه عند إعادة التحميل.</p>'
            : '';
        const showReloadEmpty = shouldShowFurnishedToggle(this.property) || Boolean(options.onReloadEmpty);

        fallback.innerHTML = `
            <div class="re-fallback-card" dir="rtl" role="alertdialog" aria-modal="true" aria-label="تم فقدان سياق الرسوميات">
                <div class="re-fallback-header">
                    <h3>تم فقدان سياق الرسوميات (WebGL)</h3>
                    <p class="re-fallback-sub">توقف العرض ثلاثي الأبعاد مؤقتًا لتحرير ذاكرة الرسوميات. يمكنك إعادة تحميل الصفحة للمتابعة.</p>
                </div>
                ${previewNote}
                ${thumb ? `<img class="re-fallback-img" src="${escapeHtml(thumb)}" alt="${escapeHtml(this.property.title)}" />` : ''}
                <div class="re-fallback-actions">
                    <button class="re-reload-btn" type="button">إعادة تحميل العرض</button>
                    ${
                        showReloadEmpty
                            ? '<button class="re-reload-empty-btn" type="button">إعادة التحميل بدون أثاث (Reload Empty)</button>'
                            : ''
                    }
                </div>
            </div>
        `;

        const signal = this.listenerAbort?.signal;
        const reloadBtn = fallback.querySelector<HTMLButtonElement>('.re-reload-btn');
        if (reloadBtn) {
            reloadBtn.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    if (options.onReload) {
                        options.onReload();
                    } else if (typeof window !== 'undefined') {
                        window.location.reload();
                    }
                },
                signal ? { signal } : undefined
            );
        }
        const reloadEmptyBtn = fallback.querySelector<HTMLButtonElement>('.re-reload-empty-btn');
        if (reloadEmptyBtn) {
            reloadEmptyBtn.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    if (options.onReloadEmpty) {
                        options.onReloadEmpty();
                    } else if (typeof window !== 'undefined') {
                        window.location.replace(buildReloadEmptyUrl(window.location.href));
                    }
                },
                signal ? { signal } : undefined
            );
        }
    }

    private formatFloor(floor?: number): string {
        if (floor === null || floor === undefined || Number.isNaN(floor)) return '—';
        if (floor === 0) return 'الأرضي';
        return String(floor);
    }

    private getCurrentSceneItem(): SceneItemDto | undefined {
        return this.sceneItemsByKey.get(this.activeSceneId);
    }

    private updatePillActiveStates() {
        for (const [rid, pill] of this.pillElements) {
            const isActive = rid === this.activeSceneId;
            pill.classList.toggle('active', isActive);
            if (isActive && typeof pill.scrollIntoView === 'function') {
                pill.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
            }
        }
    }

    private renderHotspots() {
        if (!this.rootElement) return;
        const container = this.rootElement.querySelector<HTMLElement>('.re-hotspots-layer');
        if (!container) return;

        this.hotspotAbort?.abort();
        this.hotspotAbort = new AbortController();
        const signal = this.hotspotAbort.signal;

        container.innerHTML = '';
        this.hotspotElements.clear();

        const scene = this.getCurrentSceneItem();
        if (!scene?.hotspots || !scene.hotspots.length) return;

        for (const hs of scene.hotspots) {
            const targetKey = hs.targetInstanceId || hs.targetSceneId;
            const pin = document.createElement('div');
            pin.className = 're-hotspot-pin';
            pin.setAttribute('data-target-scene', targetKey);
            pin.innerHTML = `
                <div class="re-hotspot-dot"></div>
                <span class="re-hotspot-label">${escapeHtml(hs.label)}</span>
            `;

            pin.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    this.callbacks.onHotspotClicked(targetKey, hs.targetPose);
                },
                { signal }
            );

            container.appendChild(pin);
            this.hotspotElements.set(hs.id, pin);
        }
    }

    private render() {
        const root = document.createElement('div');
        root.className = 're-hud-container';
        root.setAttribute('dir', 'rtl');
        applyBrandingTheme(this.property.branding, root);

        const brandName = (this.property.branding?.displayName || this.property.officeContactName || '').trim();
        const brandLogoUrl = isSafeImageUrl(this.property.branding?.logoUrl);
        const statusRibbon = getStatusRibbonInfo(this.property);
        const whatsAppUrl = buildWhatsAppInquiryUrl(this.property.branding?.whatsAppNumber, this.property.title);
        const showFurnishedToggle = shouldShowFurnishedToggle(this.property);

        const priceText =
            this.property.price > 0
                ? `${this.property.price.toLocaleString()} ${this.property.currency || ''}`.trim()
                : 'عند التواصل';
        const areaText = this.property.areaSqm > 0 ? `${this.property.areaSqm} م²` : '—';
        const cityText = [this.property.city, this.property.district].filter(Boolean).join(' - ') || '—';
        const floorText = this.formatFloor(this.property.floorNumber);
        const roomsText = this.property.roomsCount > 0 ? String(this.property.roomsCount) : '—';
        const bathsText = this.property.bathroomsCount > 0 ? String(this.property.bathroomsCount) : '—';
        const finishingText = this.property.finishingType || '—';

        const brandBadgeHtml =
            brandName || brandLogoUrl
                ? `<div class="re-brand-badge">
                        ${brandLogoUrl ? `<img class="re-brand-logo" src="${escapeHtml(brandLogoUrl)}" alt="${escapeHtml(brandName || 'شعار المكتب')}" />` : ''}
                        ${brandName ? `<span class="re-brand-name">${escapeHtml(brandName)}</span>` : ''}
                   </div>`
                : '';

        const statusRibbonHtml = statusRibbon
            ? `<div class="re-status-ribbon is-${statusRibbon.status.toLowerCase()}" role="status" aria-live="polite">
                    <span class="re-status-ribbon-text">${escapeHtml(statusRibbon.label)}</span>
                    ${
                        whatsAppUrl
                            ? `<a class="re-status-whatsapp" href="${escapeHtml(whatsAppUrl)}" target="_blank" rel="noopener noreferrer">استفسر عن عقارات مشابهة</a>`
                            : ''
                    }
               </div>`
            : '';

        const furnishedToggleHtml = showFurnishedToggle
            ? `<div class="re-furnished-toggle" role="group" aria-label="حالة الفرش">
                    <button class="re-toggle-btn ${this.furnishedActive ? 'active' : ''}"
                            data-furnished="true"
                            aria-pressed="${this.furnishedActive ? 'true' : 'false'}"
                            type="button">
                        مفروشة (Furnished)
                    </button>
                    <button class="re-toggle-btn ${!this.furnishedActive ? 'active' : ''}"
                            data-furnished="false"
                            aria-pressed="${!this.furnishedActive ? 'true' : 'false'}"
                            type="button">
                        فاضية (Empty)
                    </button>
               </div>`
            : '';

        root.innerHTML = `
            <!-- Minimal Corner Controls (keep 3D model completely unobstructed) -->
            <div class="re-top-bar">
                <div class="re-top-start">
                    <button class="re-pill-btn re-details-btn" type="button" aria-label="عرض تفاصيل العقار">
                        <span class="re-btn-icon">ℹ</span>
                        <span>تفاصيل</span>
                    </button>
                    ${brandBadgeHtml}
                    ${
                        statusRibbon
                            ? `<span class="re-inline-status is-${statusRibbon.status.toLowerCase()}">${escapeHtml(statusRibbon.shortLabel)}</span>`
                            : ''
                    }
                </div>
                <span class="re-loading-badge" style="display:none" aria-live="polite"></span>
                <button class="re-pill-btn re-reset-btn" type="button" title="إعادة ضبط الكاميرا" aria-label="إعادة ضبط الكاميرا">
                    <span>⌖ إعادة ضبط</span>
                </button>
            </div>

            ${statusRibbonHtml}

            <!-- Interactive Room Transition Hotspots -->
            <div class="re-hotspots-layer"></div>

            <!-- Compact Bottom Floating Controls + Room Pills -->
            <div class="re-bottom-dock">
                ${furnishedToggleHtml}
                <nav class="re-bottom-pills-bar" aria-label="غرف العقار">
                    <div class="re-pills-scroll">
                        ${this.property.scenes
                            .map((s) => {
                                const key = s.instanceId || s.sceneId;
                                const label = s.displayLabel || s.label;
                                return `
                            <button class="re-room-pill ${key === this.activeSceneId ? 'active' : ''}"
                                    data-room-id="${escapeHtml(key)}"
                                    type="button">
                                ${escapeHtml(label)}
                            </button>
                        `;
                            })
                            .join('')}
                    </div>
                </nav>
            </div>

            <!-- Details Drawer / Modal (hidden until user clicks "تفاصيل") -->
            <div class="re-details-overlay" aria-hidden="true">
                <div class="re-details-card" role="dialog" aria-modal="true" aria-label="تفاصيل العقار">
                    <div class="re-details-top">
                        <div>
                            <span class="re-details-eyebrow">${escapeHtml(this.property.listingType || 'تفاصيل العقار')}</span>
                            <h2 class="re-details-title">${escapeHtml(this.property.title)}</h2>
                        </div>
                        <button class="re-back-btn" type="button">
                            <span>← رجوع للمجسم</span>
                        </button>
                    </div>

                    <div class="re-details-grid">
                        <div class="re-detail-item re-detail-highlight">
                            <span class="re-detail-label">السعر المطلوب</span>
                            <strong class="re-detail-val">${escapeHtml(priceText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">المساحة</span>
                            <strong class="re-detail-val">${escapeHtml(areaText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">المدينة</span>
                            <strong class="re-detail-val">${escapeHtml(cityText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">الدور</span>
                            <strong class="re-detail-val">${escapeHtml(floorText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">عدد الغرف</span>
                            <strong class="re-detail-val">${escapeHtml(roomsText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">عدد الحمامات</span>
                            <strong class="re-detail-val">${escapeHtml(bathsText)}</strong>
                        </div>
                        <div class="re-detail-item re-detail-wide">
                            <span class="re-detail-label">التشطيب</span>
                            <strong class="re-detail-val">${escapeHtml(finishingText)}</strong>
                        </div>
                    </div>

                    ${
                        this.property.publicDescription
                            ? `<div class="re-details-desc">${escapeHtml(this.property.publicDescription)}</div>`
                            : ''
                    }

                    <div class="re-details-footer">
                        ${
                            whatsAppUrl
                                ? `<a class="re-whatsapp-btn" href="${escapeHtml(whatsAppUrl)}" target="_blank" rel="noopener noreferrer">استفسر عبر واتساب</a>`
                                : ''
                        }
                        <button class="re-back-primary-btn" type="button">رجوع للمجسم ثلاثي الأبعاد</button>
                    </div>
                </div>
            </div>
        `;

        // Details open/close handlers
        this.listenerAbort?.abort();
        this.listenerAbort = new AbortController();
        const signal = this.listenerAbort.signal;

        const detailsBtn = root.querySelector('.re-details-btn');
        const detailsOverlay = root.querySelector<HTMLElement>('.re-details-overlay');
        const backBtn = root.querySelector('.re-back-btn');
        const backPrimaryBtn = root.querySelector('.re-back-primary-btn');
        const resetBtn = root.querySelector('.re-reset-btn');
        const toggleButtons = root.querySelectorAll<HTMLButtonElement>('.re-furnished-toggle .re-toggle-btn');

        toggleButtons.forEach((btn) => {
            btn.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    const nextFurnished = btn.getAttribute('data-furnished') === 'true';
                    if (nextFurnished === this.furnishedActive) return;
                    this.setFurnishedState(nextFurnished);
                    this.callbacks.onToggleFurnished?.(nextFurnished);
                },
                { signal }
            );
        });

        detailsBtn?.addEventListener(
            'click',
            (e) => {
                e.stopPropagation();
                this.toggleDetailsModal(true);
            },
            { signal }
        );
        backBtn?.addEventListener(
            'click',
            (e) => {
                e.stopPropagation();
                this.toggleDetailsModal(false);
            },
            { signal }
        );
        backPrimaryBtn?.addEventListener(
            'click',
            (e) => {
                e.stopPropagation();
                this.toggleDetailsModal(false);
            },
            { signal }
        );
        detailsOverlay?.addEventListener(
            'click',
            (e) => {
                if (e.target === detailsOverlay) {
                    this.toggleDetailsModal(false);
                }
            },
            { signal }
        );
        resetBtn?.addEventListener(
            'click',
            (e) => {
                e.stopPropagation();
                this.callbacks.onResetCamera?.();
            },
            { signal }
        );

        const keydownHandler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                this.toggleDetailsModal(false);
            }
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', keydownHandler, { signal });
        }

        // Room switching pills (indexed in pillElements Map for O(1) active state updates)
        this.pillElements.clear();
        const pills = root.querySelectorAll<HTMLElement>('.re-room-pill');
        pills.forEach((p) => {
            const rid = p.getAttribute('data-room-id');
            if (rid) {
                this.pillElements.set(rid, p);
            }
            p.addEventListener(
                'click',
                (e) => {
                    e.stopPropagation();
                    if (rid && rid !== this.activeSceneId) {
                        this.setActiveScene(rid);
                        this.callbacks.onSelectRoom(rid);
                    }
                },
                { signal }
            );
        });

        const mount = this.container.classList.contains('sse-viewer')
            ? this.container
            : this.container.querySelector('.sse-viewer') || this.container;
        mount.appendChild(root);
        this.rootElement = root;
        this.renderHotspots();
    }

    public attachToContainer(container: HTMLElement) {
        if (!this.rootElement) return;
        const mount = container.classList.contains('sse-viewer')
            ? container
            : container.querySelector('.sse-viewer') || container;
        if (this.rootElement.parentElement !== mount) {
            mount.appendChild(this.rootElement);
        }
    }

    public destroy() {
        if (this.errorTimer) {
            clearTimeout(this.errorTimer);
            this.errorTimer = null;
        }
        this.hotspotAbort?.abort();
        this.hotspotAbort = null;
        this.listenerAbort?.abort();
        this.listenerAbort = null;
        if (this.rootElement && this.rootElement.parentElement) {
            this.rootElement.parentElement.removeChild(this.rootElement);
            this.rootElement = null;
        }
        this.hotspotElements.clear();
        this.pillElements.clear();
        this.sceneItemsByKey.clear();
        this.scenesByKey.clear();
    }
}
