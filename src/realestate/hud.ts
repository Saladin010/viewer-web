import type { GraphNode } from 'playcanvas';
import { Vec3 } from 'playcanvas';

import type { ListingStatus, PropertyBrandingDto, PropertyPublicShareDto, SceneItemDto, SceneModelDto } from './types';
import { buildReloadEmptyUrl } from './webgl';

export type HudLocale = 'ar' | 'en';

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
        el.style.setProperty('--brand-primary', tokens.primary);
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

export const getStatusRibbonInfo = (
    property: PropertyPublicShareDto,
    lang: HudLocale = 'ar'
): StatusRibbonInfo | null => {
    const isEn = lang === 'en';
    switch (property.listingStatus) {
        case 'Reserved':
            return {
                status: 'Reserved',
                label: isEn ? 'Currently Reserved' : 'العقار محجوز حالياً — Reserved',
                shortLabel: isEn ? 'Reserved' : 'محجوز'
            };
        case 'Sold':
            return {
                status: 'Sold',
                label: isEn ? 'Sold' : 'تم البيع — Sold',
                shortLabel: isEn ? 'Sold' : 'تم البيع'
            };
        case 'Rented':
            return {
                status: 'Rented',
                label: isEn ? 'Rented' : 'تم التأجير — Rented',
                shortLabel: isEn ? 'Rented' : 'تم التأجير'
            };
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

export const escapeHtml = (value: unknown): string => {
    const str = value == null ? '' : String(value);
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

const resolveHudLocale = (): HudLocale => {
    if (typeof window !== 'undefined' && window.location?.search) {
        try {
            const langParam = new URLSearchParams(window.location.search).get('lang')?.toLowerCase();
            if (langParam === 'en') return 'en';
            if (langParam === 'ar') return 'ar';
        } catch {
            // Fall through to document attributes
        }
    }
    if (typeof document !== 'undefined' && document.documentElement) {
        const docLang = (document.documentElement.lang || '').toLowerCase();
        if (docLang.startsWith('en')) return 'en';
        if (document.documentElement.dir === 'ltr') return 'en';
    }
    return 'ar';
};

interface HudCopy {
    details: string;
    detailsAria: string;
    reset: string;
    resetAria: string;
    whatsappShort: string;
    whatsappInquire: string;
    similarProperties: string;
    furnished: string;
    empty: string;
    furnishingGroupAria: string;
    roomsNavAria: string;
    propertyDetails: string;
    backToModel: string;
    backToTour: string;
    askingPrice: string;
    uponRequest: string;
    area: string;
    areaUnit: string;
    location: string;
    floor: string;
    groundFloor: string;
    rooms: string;
    bathrooms: string;
    finishing: string;
    officeLogoAlt: string;
    loadingRooms: (loaded: number, total: number) => string;
    loadingRoom: (label: string, pct: string) => string;
    defaultRoomLabel: string;
    fallbackTitle: string;
    contextLostTitle: string;
    contextLostSub: string;
    contextLostAria: string;
    previewNote: string;
    reloadView: string;
}

const HUD_COPY: Record<HudLocale, HudCopy> = {
    ar: {
        details: 'تفاصيل',
        detailsAria: 'عرض تفاصيل العقار',
        reset: 'إعادة ضبط',
        resetAria: 'إعادة ضبط الكاميرا',
        whatsappShort: 'واتساب',
        whatsappInquire: 'استفسر عبر واتساب',
        similarProperties: 'استفسر عن عقارات مشابهة',
        furnished: 'مفروشة',
        empty: 'فاضية',
        furnishingGroupAria: 'حالة الفرش',
        roomsNavAria: 'غرف العقار',
        propertyDetails: 'تفاصيل العقار',
        backToModel: 'رجوع للمجسم',
        backToTour: 'رجوع للمجسم ثلاثي الأبعاد',
        askingPrice: 'السعر المطلوب',
        uponRequest: 'عند التواصل',
        area: 'المساحة',
        areaUnit: 'م²',
        location: 'الموقع',
        floor: 'الدور',
        groundFloor: 'الأرضي',
        rooms: 'عدد الغرف',
        bathrooms: 'عدد الحمامات',
        finishing: 'التشطيب',
        officeLogoAlt: 'شعار المكتب',
        loadingRooms: (loaded, total) => `جاري تحميل الغرف ${loaded} / ${total}...`,
        loadingRoom: (label, pct) => `جاري تحميل ${label}${pct}...`,
        defaultRoomLabel: 'الغرفة',
        fallbackTitle: 'تعذر عرض المجسم ثلاثي الأبعاد',
        contextLostTitle: 'تم فقدان سياق الرسوميات (WebGL)',
        contextLostSub: 'توقف العرض ثلاثي الأبعاد مؤقتاً لتحرير ذاكرة الرسوميات. يمكنك إعادة تحميل الصفحة للمتابعة.',
        contextLostAria: 'تم فقدان سياق الرسوميات',
        previewNote: 'ملاحظة: في وضع المعاينة المستقلة، قد يلزم إعادة فتح المعاينة من لوحة التحكم لأن رمز الجلسة لا يتم حفظه عند إعادة التحميل.',
        reloadView: 'إعادة تحميل العرض'
    },
    en: {
        details: 'Details',
        detailsAria: 'Show property details',
        reset: 'Reset',
        resetAria: 'Reset camera view',
        whatsappShort: 'WhatsApp',
        whatsappInquire: 'Inquire via WhatsApp',
        similarProperties: 'Similar properties',
        furnished: 'Furnished',
        empty: 'Empty',
        furnishingGroupAria: 'Furnishing mode',
        roomsNavAria: 'Property rooms',
        propertyDetails: 'Property Details',
        backToModel: 'Back to 3D',
        backToTour: 'Back to 3D Tour',
        askingPrice: 'Asking Price',
        uponRequest: 'Upon request',
        area: 'Area',
        areaUnit: 'm²',
        location: 'Location',
        floor: 'Floor',
        groundFloor: 'Ground',
        rooms: 'Bedrooms',
        bathrooms: 'Bathrooms',
        finishing: 'Finishing',
        officeLogoAlt: 'Office logo',
        loadingRooms: (loaded, total) => `Loading rooms ${loaded} / ${total}...`,
        loadingRoom: (label, pct) => `Loading ${label}${pct}...`,
        defaultRoomLabel: 'room',
        fallbackTitle: 'Unable to display 3D model',
        contextLostTitle: 'Graphics context lost (WebGL)',
        contextLostSub: 'The 3D view paused temporarily to free GPU memory. Reload to continue exploring.',
        contextLostAria: 'Graphics context lost',
        previewNote: 'Note: In standalone preview mode, reopen the preview from the dashboard because session tokens are not persisted across reloads.',
        reloadView: 'Reload 3D View'
    }
};

const SVG_ATTRS =
    'width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

const ICONS = {
    info: `<svg ${SVG_ATTRS}><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
    reset: `<svg ${SVG_ATTRS}><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`,
    whatsapp: `<svg ${SVG_ATTRS}><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`,
    arrowBack: `<svg class="re-arrow-icon" ${SVG_ATTRS}><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>`,
    alert: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`
};

const tmpWorldVec = new Vec3();

export class RealEstateHUD {
    private container: HTMLElement;
    private property: PropertyPublicShareDto;
    private activeSceneId: string;
    private callbacks: RealEstateHUDCallbacks;
    private locale: HudLocale;
    private t: HudCopy;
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
        this.locale = resolveHudLocale();
        this.t = HUD_COPY[this.locale];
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

        this.renderBadge(this.t.loadingRooms(loaded, total));
    }

    public setRoomLoading(loading: boolean, roomLabel?: string, progressPercent?: number) {
        this.roomLoadingActive = loading;
        if (this.errorTimer) {
            clearTimeout(this.errorTimer);
            this.errorTimer = null;
        }
        if (!this.rootElement) return;

        if (loading) {
            const label = roomLabel ? roomLabel.trim() : this.t.defaultRoomLabel;
            const pct =
                typeof progressPercent === 'number' && Number.isFinite(progressPercent) && progressPercent > 0 && progressPercent < 100
                    ? ` (${Math.trunc(progressPercent)}%)`
                    : '';
            this.renderBadge(this.t.loadingRoom(label, pct));
            return;
        }

        if (this.bgTotal > 1 && this.bgLoaded < this.bgTotal) {
            this.renderBadge(this.t.loadingRooms(this.bgLoaded, this.bgTotal));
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

        const dir = this.locale === 'en' ? 'ltr' : 'rtl';
        const thumb = isSafeImageUrl(this.property.thumbnailUrl);
        const locationText = [this.property.city, this.property.district].filter(Boolean).join(' - ') || '—';
        const priceText =
            this.property.price > 0
                ? `${this.property.price.toLocaleString()} ${this.property.currency || ''}`.trim()
                : this.t.uponRequest;

        fallback.innerHTML = `
            <div class="re-fallback-card" dir="${dir}">
                <div class="re-fallback-header">
                    <span class="re-fallback-icon">${ICONS.alert}</span>
                    <h3>${escapeHtml(this.t.fallbackTitle)}</h3>
                    <p class="re-fallback-sub">${escapeHtml(reason)}</p>
                </div>
                ${thumb ? `<img class="re-fallback-img" src="${escapeHtml(thumb)}" alt="${escapeHtml(this.property.title)}" />` : ''}
                <div class="re-fallback-info">
                    <h4 dir="auto">${escapeHtml(this.property.title)}</h4>
                    <p><strong>${escapeHtml(this.t.location)}:</strong> <span dir="auto">${escapeHtml(locationText)}</span></p>
                    <p><strong>${escapeHtml(this.t.askingPrice)}:</strong> ${escapeHtml(priceText)}</p>
                    <p><strong>${escapeHtml(this.t.area)}:</strong> ${this.property.areaSqm > 0 ? `${escapeHtml(this.property.areaSqm)} ${escapeHtml(this.t.areaUnit)}` : '—'} | <strong>${escapeHtml(this.t.floor)}:</strong> ${escapeHtml(this.formatFloor(this.property.floorNumber))}</p>
                    <p><strong>${escapeHtml(this.t.rooms)}:</strong> ${escapeHtml(this.property.roomsCount || '—')} | <strong>${escapeHtml(this.t.bathrooms)}:</strong> ${escapeHtml(this.property.bathroomsCount || '—')} | <strong>${escapeHtml(this.t.finishing)}:</strong> <span dir="auto">${escapeHtml(this.property.finishingType || '—')}</span></p>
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

        const dir = this.locale === 'en' ? 'ltr' : 'rtl';
        const thumb = isSafeImageUrl(this.property.thumbnailUrl);
        const previewNote = options.isStandalonePreview
            ? `<p class="re-fallback-note">${escapeHtml(this.t.previewNote)}</p>`
            : '';
        const showReloadEmpty = shouldShowFurnishedToggle(this.property) || Boolean(options.onReloadEmpty);

        fallback.innerHTML = `
            <div class="re-fallback-card" dir="${dir}" role="alertdialog" aria-modal="true" aria-label="${escapeHtml(this.t.contextLostAria)}">
                <div class="re-fallback-header">
                    <span class="re-fallback-icon">${ICONS.alert}</span>
                    <h3>${escapeHtml(this.t.contextLostTitle)}</h3>
                    <p class="re-fallback-sub">${escapeHtml(this.t.contextLostSub)}</p>
                </div>
                ${previewNote}
                ${thumb ? `<img class="re-fallback-img" src="${escapeHtml(thumb)}" alt="${escapeHtml(this.property.title)}" />` : ''}
                <div class="re-fallback-actions">
                    <button class="re-reload-btn" type="button">${escapeHtml(this.t.reloadView)}</button>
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
        if (floor === 0) return this.t.groundFloor;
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
                <span class="re-hotspot-label" dir="auto">${escapeHtml(hs.label)}</span>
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
        root.setAttribute('dir', this.locale === 'en' ? 'ltr' : 'rtl');
        root.setAttribute('data-locale', this.locale);
        applyBrandingTheme(this.property.branding, root);

        const brandName = (this.property.branding?.displayName || this.property.officeContactName || '').trim();
        const brandLogoUrl = isSafeImageUrl(this.property.branding?.logoUrl);
        const statusRibbon = getStatusRibbonInfo(this.property, this.locale);
        const whatsAppUrl = buildWhatsAppInquiryUrl(this.property.branding?.whatsAppNumber, this.property.title);
        const showFurnishedToggle = shouldShowFurnishedToggle(this.property);

        const priceText =
            this.property.price > 0
                ? `${this.property.price.toLocaleString()} ${this.property.currency || ''}`.trim()
                : this.t.uponRequest;
        const areaText = this.property.areaSqm > 0 ? `${this.property.areaSqm} ${this.t.areaUnit}` : '—';
        const cityText = [this.property.city, this.property.district].filter(Boolean).join(' - ') || '—';
        const floorText = this.formatFloor(this.property.floorNumber);
        const roomsText = this.property.roomsCount > 0 ? String(this.property.roomsCount) : '—';
        const bathsText = this.property.bathroomsCount > 0 ? String(this.property.bathroomsCount) : '—';
        const finishingText = this.property.finishingType || '—';

        const brandBadgeHtml =
            brandName || brandLogoUrl
                ? `<div class="re-brand-badge">
                        ${
                            brandLogoUrl
                                ? `<span class="re-brand-logo-frame"><img class="re-brand-logo" src="${escapeHtml(brandLogoUrl)}" alt="${escapeHtml(brandName || this.t.officeLogoAlt)}" /></span>`
                                : ''
                        }
                        ${brandName ? `<span class="re-brand-name" dir="auto">${escapeHtml(brandName)}</span>` : ''}
                   </div>`
                : '';

        const propChipHtml =
            this.property.title
                ? `<div class="re-prop-chip">
                        <div class="re-prop-info">
                            <span class="re-prop-title" dir="auto">${escapeHtml(this.property.title)}</span>
                            <span class="re-prop-meta" dir="auto">${escapeHtml(cityText)}</span>
                        </div>
                        <span class="re-prop-divider" aria-hidden="true"></span>
                        <span class="re-prop-price">${escapeHtml(priceText)}</span>
                   </div>`
                : '';

        const statusRibbonHtml = statusRibbon
            ? `<div class="re-status-ribbon is-${statusRibbon.status.toLowerCase()}" role="status" aria-live="polite">
                    <span class="re-status-dot" aria-hidden="true"></span>
                    <span class="re-status-ribbon-text">${escapeHtml(statusRibbon.label)}</span>
                    ${
                        whatsAppUrl
                            ? `<a class="re-status-whatsapp" href="${escapeHtml(whatsAppUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.whatsapp}<span>${escapeHtml(this.t.similarProperties)}</span></a>`
                            : ''
                    }
               </div>`
            : '';

        const furnishedToggleHtml = showFurnishedToggle
            ? `<div class="re-furnished-toggle" role="group" aria-label="${escapeHtml(this.t.furnishingGroupAria)}">
                    <button class="re-toggle-btn ${this.furnishedActive ? 'active' : ''}"
                            data-furnished="true"
                            aria-pressed="${this.furnishedActive ? 'true' : 'false'}"
                            type="button">
                        ${escapeHtml(this.t.furnished)}
                    </button>
                    <button class="re-toggle-btn ${!this.furnishedActive ? 'active' : ''}"
                            data-furnished="false"
                            aria-pressed="${!this.furnishedActive ? 'true' : 'false'}"
                            type="button">
                        ${escapeHtml(this.t.empty)}
                    </button>
               </div>`
            : '';

        root.innerHTML = `
            <div class="re-top-bar">
                <div class="re-top-start">
                    ${brandBadgeHtml}
                    ${propChipHtml}
                    ${
                        statusRibbon
                            ? `<span class="re-inline-status is-${statusRibbon.status.toLowerCase()}"><span class="re-status-dot" aria-hidden="true"></span><span>${escapeHtml(statusRibbon.shortLabel)}</span></span>`
                            : ''
                    }
                </div>
                <span class="re-loading-badge" style="display:none" aria-live="polite"></span>
                <div class="re-top-end">
                    ${
                        whatsAppUrl
                            ? `<a class="re-top-whatsapp-btn" href="${escapeHtml(whatsAppUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(this.t.whatsappInquire)}">${ICONS.whatsapp}<span class="re-top-wa-label">${escapeHtml(this.t.whatsappShort)}</span></a>`
                            : ''
                    }
                    <button class="re-pill-btn re-details-btn" type="button" aria-label="${escapeHtml(this.t.detailsAria)}">
                        ${ICONS.info}
                        <span>${escapeHtml(this.t.details)}</span>
                    </button>
                    <button class="re-pill-btn re-reset-btn" type="button" title="${escapeHtml(this.t.resetAria)}" aria-label="${escapeHtml(this.t.resetAria)}">
                        ${ICONS.reset}
                        <span>${escapeHtml(this.t.reset)}</span>
                    </button>
                </div>
            </div>

            ${statusRibbonHtml}

            <div class="re-hotspots-layer"></div>

            <div class="re-bottom-dock">
                ${furnishedToggleHtml}
                <nav class="re-bottom-pills-bar" aria-label="${escapeHtml(this.t.roomsNavAria)}">
                    <div class="re-pills-scroll">
                        ${this.property.scenes
                            .map((s) => {
                                const key = s.instanceId || s.sceneId;
                                const label = s.displayLabel || s.label;
                                return `
                            <button class="re-room-pill ${key === this.activeSceneId ? 'active' : ''}"
                                    data-room-id="${escapeHtml(key)}"
                                    dir="auto"
                                    type="button">
                                ${escapeHtml(label)}
                            </button>
                        `;
                            })
                            .join('')}
                    </div>
                </nav>
            </div>

            <div class="re-details-overlay" aria-hidden="true">
                <div class="re-details-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(this.t.propertyDetails)}">
                    <div class="re-details-top">
                        <div>
                            <span class="re-details-eyebrow">${escapeHtml(this.property.listingType || this.t.propertyDetails)}</span>
                            <h2 class="re-details-title" dir="auto">${escapeHtml(this.property.title)}</h2>
                        </div>
                        <button class="re-back-btn" type="button">
                            ${ICONS.arrowBack}
                            <span>${escapeHtml(this.t.backToModel)}</span>
                        </button>
                    </div>

                    <div class="re-details-grid">
                        <div class="re-detail-item re-detail-highlight">
                            <span class="re-detail-label">${escapeHtml(this.t.askingPrice)}</span>
                            <strong class="re-detail-val">${escapeHtml(priceText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">${escapeHtml(this.t.area)}</span>
                            <strong class="re-detail-val">${escapeHtml(areaText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">${escapeHtml(this.t.location)}</span>
                            <strong class="re-detail-val" dir="auto">${escapeHtml(cityText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">${escapeHtml(this.t.floor)}</span>
                            <strong class="re-detail-val">${escapeHtml(floorText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">${escapeHtml(this.t.rooms)}</span>
                            <strong class="re-detail-val">${escapeHtml(roomsText)}</strong>
                        </div>
                        <div class="re-detail-item">
                            <span class="re-detail-label">${escapeHtml(this.t.bathrooms)}</span>
                            <strong class="re-detail-val">${escapeHtml(bathsText)}</strong>
                        </div>
                        <div class="re-detail-item re-detail-wide">
                            <span class="re-detail-label">${escapeHtml(this.t.finishing)}</span>
                            <strong class="re-detail-val" dir="auto">${escapeHtml(finishingText)}</strong>
                        </div>
                    </div>

                    ${
                        this.property.publicDescription
                            ? `<div class="re-details-desc" dir="auto">${escapeHtml(this.property.publicDescription)}</div>`
                            : ''
                    }

                    <div class="re-details-footer">
                        ${
                            whatsAppUrl
                                ? `<a class="re-whatsapp-btn" href="${escapeHtml(whatsAppUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.whatsapp}<span>${escapeHtml(this.t.whatsappInquire)}</span></a>`
                                : ''
                        }
                        <button class="re-back-primary-btn" type="button">${escapeHtml(this.t.backToTour)}</button>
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
