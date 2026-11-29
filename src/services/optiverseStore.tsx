import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  AUDIT0,
  BRANDS0,
  CRM_CUSTOMERS0,
  DEFAULT_LANDING_PREVIEW_FRAMES,
  DEFAULT_SHOP_ID,
  EXTRAS0,
  INQ0,
  LENS_TYPES0,
  PAYMENTS0,
  PLANS0,
  PLATFORM_SETTINGS0,
  PRODUCTS0,
  SHOPS0,
} from '../data/seed';
import { DEFAULT_OFFICIAL_LENS_BRANDS } from '../data/opticalLensMatrix';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { idbLoadSnapshot, idbSaveSnapshot } from '../utils/indexedDbStore';
import { cachedQuery, clearAllQueryCache, invalidateCache, isAbortError } from '../utils/queryCache';
import { optimizeImageForUpload } from '../utils/imageUploadOptimizer';
import { PASSWORD_STRENGTH_ERROR_AR, checkPasswordStrength } from '../utils/passwordStrength';
import {
  AuditLog,
  AuthSession,
  Brand,
  CartItem,
  CrmCustomer,
  Inquiry,
  LensType,
  MerchantLensBrandConfig,
  PaymentRecord,
  Plan,
  PlatformSettings,
  Product,
  ProductImage,
  ProductReview,
  ProtectionExtra,
  Shop,
} from '../types';

const STORAGE_KEY = 'optiverse_state_v2';
const MY_INQ_KEY = 'optiverse_my_inquiries_v1';
const FAV_STORAGE_KEY = 'optiverse_fav_by_shop_v1';
const CART_STORAGE_KEY = 'optiverse_cart_by_shop_v1';
const SHOP_PREFS_STORAGE_KEY = 'optiverse_shop_prefs_v1';

interface LocalShopPrefs {
  promoBannerEnabled?: boolean;
  promoBannerText?: string;
  reminderNotificationsEnabled?: boolean;
}

function readShopPrefsMap(): Record<string, LocalShopPrefs> {
  try {
    const raw = localStorage.getItem(SHOP_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore
  }
  return {};
}

function writeShopPrefsPatch(shopId: string, patch: LocalShopPrefs) {
  try {
    const map = readShopPrefsMap();
    map[shopId] = { ...(map[shopId] || {}), ...patch };
    localStorage.setItem(SHOP_PREFS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export type ModalState =
  | null
  | 'addshop'
  | 'addprod'
  | { t: 'editprod'; p: Product }
  | { t: 'delprod'; p: Product }
  | { t: 'renew'; s: Shop }
  | { t: 'editplan'; s: Shop }
  | { t: 'addpayment'; s?: Shop }
  | { t: 'view3d'; p: Product }
  | { t: 'share'; link: string }
  | { t: 'vote'; p: Product; p2?: Product; link: string }
  | { t: 'catitem'; kind: 'lens' | 'brand' | 'extra'; item?: any }
  | { t: 'catdel'; kind: 'lens' | 'brand' | 'extra'; item: any }
  | { t: 'disc'; kind: 'lens' | 'brand' | 'extra' | 'prod'; item: any }
  | { t: 'ba'; lens: string }
  | { t: 'zoom'; q: Inquiry }
  | { t: 'confirmq'; q: Inquiry }
  | { t: 'altq'; q: Inquiry }
  | { t: 'sent'; q: Inquiry }
  | { t: 'checkout'; total: number };

export function getShopDaysLeft(shop: Shop): number {
  if (shop.status === 'trial' && shop.trialEndsAt) {
    const ms = new Date(shop.trialEndsAt).getTime() - Date.now();
    return Math.max(0, Math.ceil(ms / 86400000));
  }
  if (shop.expiresAt) {
    const expMs = Date.parse(shop.expiresAt);
    if (Number.isFinite(expMs)) {
      return Math.max(0, Math.ceil((expMs - Date.now()) / 86400000));
    }
  }
  return Math.max(0, shop.days);
}

export function isShopExpiredOrPaused(shop: Shop): boolean {
  if (shop.isDemoAdminStore) return false;
  if (shop.status === 'paused' || shop.status === 'expired') return true;
  if (shop.status === 'trial' && getShopDaysLeft(shop) <= 0) return true;
  return false;
}

export function isAdminRole(role?: string | null): boolean {
  return role === 'admin' || role === 'super_admin';
}

export function getShopMaxProducts(shop: Shop, settings: PlatformSettings): number {
  if (shop.isDemoAdminStore) return 1000;
  if (shop.status === 'pending') {
    return 3;
  }
  if (shop.status === 'trial') {
    const trialCap = settings.trialMaxProducts ?? 20;
    return trialCap + (shop.topupCredits || 0);
  }
  const matchedPlan =
    settings.plans.find((p) => p.tierKey === shop.planTier || p.name === shop.plan) ||
    settings.plans[0];
  const baseCap = matchedPlan?.maxProducts ?? 100;
  return baseCap + (shop.topupCredits || 0);
}

export function getShopPlanCapabilities(shop: Shop, settings: PlatformSettings): Plan {
  const matchedPlan =
    settings.plans.find((p) => p.tierKey === shop.planTier || p.name === shop.plan) ||
    settings.plans[0] ||
    PLANS0[0];
  const explicitLimit = Number(shop.aiCreditsLimit ?? 0);
  if (shop.isDemoAdminStore || explicitLimit >= 99999) {
    return {
      ...matchedPlan,
      tierKey: shop.isDemoAdminStore ? 'premium' : matchedPlan.tierKey,
      maxProducts: shop.isDemoAdminStore ? 1000 : matchedPlan.maxProducts,
      monthlyAiCredits: Math.max(999999, explicitLimit || 0),
      turboUploadEnabled: shop.isDemoAdminStore ? true : matchedPlan.turboUploadEnabled,
      cameraPdRulerEnabled: shop.isDemoAdminStore ? true : matchedPlan.cameraPdRulerEnabled,
      featuredBoostEnabled: shop.isDemoAdminStore ? true : matchedPlan.featuredBoostEnabled,
    };
  }
  if (shop.status === 'pending') {
    return {
      ...matchedPlan,
      name: 'بانتظار التأكيد',
      maxProducts: 3,
      turboUploadEnabled: false,
    };
  }
  if (shop.status === 'trial') {
    return {
      ...matchedPlan,
      name: 'الأساسية',
      tierKey: 'basic',
      price: 599,
      maxProducts: settings.trialMaxProducts ?? 20,
      monthlyAiCredits: settings.trialAiCredits ?? 25,
      turboUploadEnabled: false,
    };
  }
  return matchedPlan;
}

function getAdminOwnerEmail(): string {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env || {};
  return String(metaEnv.VITE_ADMIN_EMAIL || '').trim().toLowerCase();
}

export async function resolveRxImageUrl(val?: string | null): Promise<string> {
  if (!val || val === 'demo') return val || '';
  if (!val.startsWith('optiverse-rx://')) return val;
  if (!supabase) return '';
  const sess = await ensureReadySupabaseSession();
  if (!sess?.user) return '';
  const path = val.slice('optiverse-rx://'.length);
  if (!path) return '';
  const { data } = await supabase.storage.from('optiverse-rx').createSignedUrl(path, 3600);
  return data?.signedUrl || '';
}

export function useResolvedRxUrl(val?: string | null): string {
  const [resolved, setResolved] = useState<string>(() =>
    val && !val.startsWith('optiverse-rx://') ? val : ''
  );

  useEffect(() => {
    let active = true;
    if (!val) {
      setResolved('');
      return;
    }
    if (!val.startsWith('optiverse-rx://')) {
      setResolved(val);
      return;
    }
    resolveRxImageUrl(val)
      .then((url) => {
        if (active && url) setResolved(url);
      })
      .catch(() => {
        if (active) setResolved('');
      });
    return () => {
      active = false;
    };
  }, [val]);

  return resolved;
}

function makeSlug(name: string): string {
  const base =
    name
      .trim()
      .toLowerCase()
      .replace(/[^\w\u0600-\u06FF]+/g, '-')
      .replace(/^-|-$/g, '') || 'shop-' + Date.now();
  return `${base}-${Math.floor(100 + Math.random() * 900)}`;
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

interface PersistedSnapshot {
  shops: Shop[];
  products: Product[];
  reviews?: ProductReview[];
  inq: Inquiry[];
  crmCustomers?: CrmCustomer[];
  lensTypes: LensType[];
  brands: Brand[];
  extras: ProtectionExtra[];
  plans: Plan[];
  platformSettings?: PlatformSettings;
  payments: PaymentRecord[];
  auditLogs: AuditLog[];
  extraShops: number;
}

function normalizeCatalogShopIds<T extends { shopId?: string }>(items: T[]): T[] {
  return items.map((item) => (item.shopId ? item : { ...item, shopId: DEFAULT_SHOP_ID }));
}

function loadSnapshot(): PersistedSnapshot {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && raw.includes('data:image/')) {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  if (isSupabaseConfigured) {
    return {
      shops: [],
      products: [],
      reviews: [],
      inq: [],
      crmCustomers: [],
      lensTypes: LENS_TYPES0,
      brands: BRANDS0,
      extras: EXTRAS0,
      plans: PLANS0,
      platformSettings: PLATFORM_SETTINGS0,
      payments: [],
      auditLogs: [],
      extraShops: 0,
    };
  }
  return {
    shops: SHOPS0,
    products: PRODUCTS0,
    reviews: [],
    inq: INQ0,
    crmCustomers: CRM_CUSTOMERS0,
    lensTypes: LENS_TYPES0,
    brands: BRANDS0,
    extras: EXTRAS0,
    plans: PLANS0,
    platformSettings: PLATFORM_SETTINGS0,
    payments: PAYMENTS0,
    auditLogs: AUDIT0,
    extraShops: 0,
  };
}

function loadJsonMap<T>(key: string, fallback: Record<string, T>): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore
  }
  return fallback;
}

function getMyInquiryIds(): string[] {
  try {
    return JSON.parse(localStorage.getItem(MY_INQ_KEY) || '[]');
  } catch {
    return [];
  }
}

function addMyInquiryId(id: string) {
  try {
    const ids = getMyInquiryIds();
    if (!ids.includes(id)) {
      localStorage.setItem(MY_INQ_KEY, JSON.stringify([id, ...ids].slice(0, 50)));
    }
  } catch {
    // ignore
  }
}

export interface PaginatedResult<T> {
  rows: T[];
  totalCount: number | null;
  hasMore: boolean;
}

export interface AdminStatsSummary {
  totalShops: number;
  pendingShops: number;
  activeShops: number;
  trialShops: number;
  pausedOrExpiredShops: number;
  totalProducts: number;
  totalInquiries: number;
  totalCrmCustomers: number;
  paidRevenue: number;
}

export function logSupabaseError(context: string, error: any) {
  if (!error) return;
  console.error(`[Supabase Error in ${context}]`, {
    message: error?.message,
    details: error?.details,
    hint: error?.hint,
    code: error?.code,
    full: error,
  });
}

async function ensureReadySupabaseSession() {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data?.session?.access_token || !data?.session?.user) {
      return null;
    }
    const sess = data.session;
    const expiresAtMs = typeof sess.expires_at === 'number' ? sess.expires_at * 1000 : 0;
    if (expiresAtMs && expiresAtMs - Date.now() < 30_000) {
      const { data: refreshed, error: refreshErr } = await supabase.auth.refreshSession();
      if (refreshErr || !refreshed?.session?.access_token || !refreshed?.session?.user) {
        return null;
      }
      return refreshed.session;
    }
    return sess;
  } catch {
    return null;
  }
}

function isAuthOrRlsError(error: any): boolean {
  if (!error) return false;
  const code = String(error?.code || '');
  const msg = String(error?.message || '').toLowerCase();
  const status = Number((error as { status?: number })?.status || 0);
  return (
    status === 401 ||
    status === 403 ||
    code === '42501' ||
    msg.includes('permission denied') ||
    msg.includes('row-level security') ||
    msg.includes('jwt')
  );
}

export function formatSupabaseError(error: any, fallbackMessage: string): string {
  if (!error) return fallbackMessage;
  const msg = String(error?.message || '');
  const details = String(error?.details || '');
  const hint = String(error?.hint || '');
  const code = String(error?.code || '');
  const combinedUpper = `${msg} ${details} ${hint} ${code}`.toUpperCase();

  if (combinedUpper.includes('RATE_LIMITED') || code === '429') {
    return 'محاولات كتير في وقت قصير، حاول بعد دقيقة';
  }
  if (
    code === '42501' ||
    msg.includes('permission denied') ||
    msg.includes('Insufficient privileges') ||
    msg.includes('row-level security') ||
    msg.includes('JWT')
  ) {
    return 'ليس لديك صلاحية لإجراء هذه العملية أو انتهت جلستك الحالية';
  }
  if (code === '23505' || msg.includes('duplicate key') || msg.includes('already exists')) {
    return 'البيانات المدخلة مسجلة مسبقاً (مكررة)';
  }
  if (code === 'PGRST116' || msg.includes('Results contain 0 rows') || msg.includes('not found')) {
    return 'لم يتم العثور على البيانات المطلوبة';
  }
  if (msg.includes('create_my_shop') || details.includes('create_my_shop')) {
    return 'تعذر تسجيل المحل حالياً، يرجى مراجعة البيانات';
  }
  if (msg.includes('Failed to fetch') || msg.includes('network') || msg.includes('NetworkError')) {
    return 'تعذر الاتصال بالخادم، يرجى التحقق من اتصالك بالإنترنت';
  }
  if (msg.includes('Email not confirmed')) {
    return 'يرجى تأكيد بريدك الإلكتروني أولاً قبل تسجيل الدخول';
  }
  if (msg.includes('Invalid login credentials')) {
    return 'البريد الإلكتروني أو كلمة المرور غير صحيحة';
  }
  if (
    code === 'weak_password' ||
    msg.includes('Password should be at least') ||
    msg.includes('weak_password')
  ) {
    return PASSWORD_STRENGTH_ERROR_AR;
  }
  if (msg.includes('User already registered') || msg.includes('already registered')) {
    return 'هذا البريد الإلكتروني مسجل بالفعل — يمكنك تسجيل الدخول مباشرة';
  }
  return error?.message || fallbackMessage;
}

export const SHOPS_PUBLIC_COLS =
  'id, slug, name, city, governorate, address, color, logo, wa_phone, status, is_featured, enable_delivery_service, maps_url, delivery_fee, delivery_areas, working_hours_start, working_hours_end, show_business_hours_bar, show_color_swatches_to_customer, show_stock_count_to_customer, hide_out_of_stock_to_customer, group_colors_in_store, merchant_lens_configs, onboarding_completed, created_at, is_demo_admin_store, plan_tier, theme_key, tagline, banner_image_url, video_url, promo_banner_enabled, promo_banner_text';

const SHOP_LIST_CORE_COLS =
  'id, owner_id, owner_name, owner_email, name, city, governorate, address, maps_url, onboarding_completed, enable_delivery_service, delivery_fee, delivery_areas, is_featured, ai_credits_limit, ai_credits_used, topup_credits, is_demo_admin_store, plan_tier, billing_cycle, slug, plan_name, price, status, days_left, trial_ends_at, expires_label, logo, color, wa_phone, created_at';

const SHOP_LIST_COLS = `${SHOP_LIST_CORE_COLS}, theme_key, expires_at`;

const SHOP_DETAIL_COLS = `${SHOP_LIST_COLS}, tagline, banner_image_url, video_url, ai_logo_generations, merchant_lens_configs, group_colors_in_store, show_color_swatches_to_customer, show_stock_count_to_customer, hide_out_of_stock_to_customer, show_business_hours_bar, working_hours_start, working_hours_end, reminder_review_hours, reminder_maintenance_months, reminder_exam_months, reminder_mode, reminder_notifications_enabled, promo_banner_enabled, promo_banner_text, recall_6m_enabled, recall_12m_enabled`;

const PRODUCT_LIST_CORE_COLS =
  'id, shop_id, code, name, description, type, cat, price, sale_price, discount_pct, frame_color, lens_color, tryon_mode, processed_image, model_3d_url, glb_url, model_calibration, frame_colors, available_colors, available_sizes, shapes, is_published, is_deleted, created_at';

const PRODUCT_LIST_COLS = `${PRODUCT_LIST_CORE_COLS}, frame_type, sub_category, image_path, front_catalog_path, side_image_path, clip_on_image_path, clip_on_front_catalog_path, clip_on_side_image_path, aspect_ratio, lens_width_mm, bridge_width_mm, temple_length_mm, total_frame_width_mm, frame_hex_color, frame_opacity, stock, is_new_collection, new_collection_until`;

const PRODUCT_IMAGE_COLS =
  'id, product_id, shop_id, angle_yaw, label, image_url, original_image_url, lens_mask_url, kind, sort_order';

const INQUIRY_COLS =
  'id, ref_code, shop_id, kind, customer_name, phone, frame_name, frame_type, frame_color, lens_color, lens_name, brand_name, extras_txt, frame_price, lens_price, add_price, initial_price, final_price, rx_image_url, pd, notes, status, alt_to, alt_from, stage, payment_method, rxn, created_at';

const CRM_CORE_COLS =
  'id, shop_id, customer_name, phone, product_id, product_name, lens_summary, pd, order_date, notes';

const CRM_COLS = `${CRM_CORE_COLS}, price_paid, rating, review_comment, recall_review_sent_at, recall_6m_sent_at, recall_12m_sent_at`;

const PAYMENT_COLS = 'id, invoice_no, shop_id, shop_name, amount, method, reference_no, status, created_at';

const AUDIT_COLS = 'id, actor_role, shop_id, action, details, created_at';

const REVIEW_COLS = 'id, product_id, shop_id, author_name, rating, comment, created_at';

const LENS_TYPE_COLS = 'id, shop_id, name_ar, name_en, description, icon, price, discount_pct, is_active, sort_order';

const BRAND_COLS = 'id, shop_id, name_ar, name_en, origin, logo, warranty_years, price, discount_pct, is_active, sort_order';

const EXTRA_COLS = 'id, shop_id, name_ar, description, price, discount_pct, icon, is_active, sort_order';

const PLATFORM_SETTINGS_CORE_COLS =
  'id, enable_prescription_lenses, allow_merchant_lens_branding_toggle, enable_sponsored_suppliers, plans, annual_discount_months, trial_days, trial_max_products, trial_ai_credits, topup_pack_frames, topup_pack_price, sponsored_suppliers';

const PLATFORM_SETTINGS_COLS = `${PLATFORM_SETTINGS_CORE_COLS}, enable_lenses_system, enable_stores_directory, landing_preview_frames, official_lens_brands`;

const PLAN_COLS =
  'id, tier_key, name, price, max_products, monthly_ai_credits, turbo_upload_enabled, camera_pd_ruler_enabled, featured_boost_enabled, is_active, features, sort_order';

export interface StoreCtxValue {
  route: string;
  navigate: (path: string) => void;
  toast: (msg: string) => void;
  modal: ModalState;
  setModal: React.Dispatch<React.SetStateAction<ModalState>>;
  session: AuthSession | null;
  setSession: React.Dispatch<React.SetStateAction<AuthSession | null>>;
  authLoading: boolean;
  signInWithSupabase: (
    email: string,
    password: string,
    expectedRole?: 'super_admin' | 'admin' | 'merchant'
  ) => Promise<{ ok: boolean; role?: 'super_admin' | 'admin' | 'merchant'; error?: string; needsMfa?: boolean }>;
  signInUnified: (
    email: string,
    password: string
  ) => Promise<{ ok: boolean; role?: 'super_admin' | 'admin' | 'merchant'; error?: string; needsMfa?: boolean }>;
  signInWithGoogle: () => Promise<{ ok: boolean; error?: string }>;
  registerMerchant: (opts: {
    email: string;
    password: string;
    ownerName?: string;
    shopName: string;
    wa: string;
    city: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  signOut: () => Promise<void>;
  getAccessToken: () => Promise<string | null>;
  platformSettings: PlatformSettings;
  savePlatformSettings: (patch: Partial<PlatformSettings>) => Promise<void>;
  shops: Shop[];
  setShops: React.Dispatch<React.SetStateAction<Shop[]>>;
  activeShop: Shop;
  userMerchantShop: Shop | null;
  userHasShop: boolean;
  refreshUserSessionAndShop: () => Promise<Shop | null>;
  setActiveShopSlug: (slug: string) => void;
  updateShop: (shopId: string, patch: Partial<Shop>) => Promise<boolean>;
  saveShopLensConfigs: (shopId: string, configs: MerchantLensBrandConfig[]) => Promise<void>;
  addTopUpCredits: (shopId: string, packFrames?: number, packPrice?: number) => Promise<void>;
  adminTopUpShopAiCredits: (shopId: string, credits?: number) => Promise<void>;
  addShopManual: (opts: {
    name: string;
    ownerName?: string;
    ownerEmail?: string;
    city?: string;
    governorate?: string;
    address?: string;
    mapsUrl?: string;
    plan?: string;
    wa?: string;
  }) => Promise<Shop>;
  extraShops: number;
  setExtraShops: React.Dispatch<React.SetStateAction<number>>;
  products: Product[];
  setProducts: React.Dispatch<React.SetStateAction<Product[]>>;
  addProduct: (
    prod: Omit<Product, 'id'>,
    images?: ProductImage[]
  ) => Promise<Product & { mergedStockDuplicate?: boolean }>;
  addProductsBulk: (items: { prod: Omit<Product, 'id'>; images?: ProductImage[] }[]) => Promise<Product[]>;
  updateProduct: (
    productId: string,
    patch: Partial<Omit<Product, 'id' | 'shopId'>>,
    replacedImages?: ProductImage[]
  ) => Promise<Product | null>;
  updateProductStock: (productId: string, delta: number) => Promise<void>;
  updateProductsBatch: (
    updates: { productId: string; patch: Partial<Omit<Product, 'id' | 'shopId'>> }[]
  ) => Promise<void>;
  toggleProductPublished: (productId: string) => Promise<void>;
  softDeleteProductByCode: (shopId: string, code: string) => Promise<{ ok: boolean; product?: Product; error?: string }>;
  softDeleteProductById: (productId: string) => Promise<void>;
  updateProductDiscount: (productId: string, disc: number) => Promise<void>;
  reviews: ProductReview[];
  addProductReview: (review: {
    productId: string;
    shopId: string;
    authorName: string;
    rating: number;
    comment: string;
  }) => Promise<ProductReview>;
  inq: Inquiry[];
  setInq: React.Dispatch<React.SetStateAction<Inquiry[]>>;
  addInquiry: (q: Inquiry) => Promise<void>;
  updateInquiry: (id: string, patch: Partial<Inquiry>) => Promise<void>;
  crmCustomers: CrmCustomer[];
  addCrmCustomer: (c: Omit<CrmCustomer, 'id'>) => Promise<CrmCustomer>;
  markCrmRecallSent: (id: string, type: 'review' | '6m' | '12m') => Promise<void>;
  lensTypes: LensType[];
  setLensTypes: React.Dispatch<React.SetStateAction<LensType[]>>;
  brands: Brand[];
  setBrands: React.Dispatch<React.SetStateAction<Brand[]>>;
  extras: ProtectionExtra[];
  setExtras: React.Dispatch<React.SetStateAction<ProtectionExtra[]>>;
  syncCatalogItem: (kind: 'lens' | 'brand' | 'extra', shopId: string, op: 'upsert' | 'delete', item: any) => Promise<void>;
  plans: Plan[];
  setPlans: React.Dispatch<React.SetStateAction<Plan[]>>;
  savePlan: (plan: Plan) => Promise<void>;
  payments: PaymentRecord[];
  setPayments: React.Dispatch<React.SetStateAction<PaymentRecord[]>>;
  recordPayment: (opts: {
    shopId?: string;
    shopName: string;
    amount: number;
    method: 'InstaPay' | 'Vodafone Cash';
    referenceNo?: string;
    status?: 'ok' | 'wait' | 'late';
  }) => Promise<void>;
  auditLogs: AuditLog[];
  logAudit: (action: string, details: string, shopId?: string) => Promise<void>;
  fav: string[];
  setFav: React.Dispatch<React.SetStateAction<string[]>>;
  cart: CartItem[];
  setCart: React.Dispatch<React.SetStateAction<CartItem[]>>;
  enterShopAsMerchant: (s: Shop) => Promise<void> | void;
  switchToAdminDemoStore: () => Promise<void>;
  exportFullBackup: () => Promise<void>;
  uploadAssetToStorage: (blob: Blob, folder: string, ext: string) => Promise<string>;
  uploadRxPrescriptionToStorage: (shopId: string, blob: Blob, ext: string) => Promise<string>;
  hydrateFromSupabase: (opts?: {
    role?: AuthSession['role'];
    shopId?: string;
    routeOverride?: string;
    force?: boolean;
  }) => Promise<void>;
  fetchStorefrontProductsPage: (opts: {
    shopId: string;
    page: number;
    pageSize?: number;
    search?: string;
    cat?: string;
  }) => Promise<PaginatedResult<Product>>;
  fetchProductDetails: (
    productId: string,
    shopId?: string
  ) => Promise<{ images: ProductImage[]; reviews: ProductReview[] }>;
  fetchPublicShopBySlug: (slug: string, force?: boolean) => Promise<Shop | null>;
  fetchPublicProductById: (productId: string, shopId?: string) => Promise<Product | null>;
  fetchDirectoryShopsPage: (opts: {
    page: number;
    pageSize?: number;
    search?: string;
    gov?: string;
  }) => Promise<PaginatedResult<Shop>>;
  fetchMerchantProductsPage: (opts: {
    shopId: string;
    page: number;
    pageSize?: number;
    search?: string;
    invFilter?: 'all' | 'in_stock' | 'low' | 'out' | 'hidden';
  }) => Promise<PaginatedResult<Product>>;
  fetchMerchantInquiriesPage: (opts: {
    shopId: string;
    page: number;
    pageSize?: number;
    search?: string;
  }) => Promise<PaginatedResult<Inquiry>>;
  fetchMerchantCrmPage: (opts: {
    shopId: string;
    page: number;
    pageSize?: number;
    search?: string;
  }) => Promise<PaginatedResult<CrmCustomer>>;
  fetchAdminShopsPage: (opts: {
    page: number;
    pageSize?: number;
    search?: string;
    statusFilter?: string;
  }) => Promise<PaginatedResult<Shop>>;
  fetchAdminPaymentsPage: (opts: { page: number; pageSize?: number }) => Promise<PaginatedResult<PaymentRecord>>;
  fetchAdminAuditLogsPage: (opts: { page: number; pageSize?: number }) => Promise<PaginatedResult<AuditLog>>;
  fetchAdminStatsSummary: () => Promise<AdminStatsSummary>;
  loadShopAdminContext: (shopId: string) => Promise<void>;
  demoShop: Shop | null;
  loadAdminDemoStore: () => Promise<Shop | null>;
  adminPreviewShopId: string | null;
  exitAdminPreview: () => void;
}

const Ctx = createContext<StoreCtxValue | null>(null);

export const useOptiVerse = () => {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useOptiVerse must be used inside OptiVerseProvider');
  return ctx;
};

export function OptiVerseProvider({ children }: { children: React.ReactNode }) {
  const initial = useRef<PersistedSnapshot>(loadSnapshot()).current;
  const [route, setRoute] = useState<string>(() => (typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/'));
  const [modal, setModal] = useState<ModalState>(null);
  const [tst, setTst] = useState<string | null>(null);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [demoShop, setDemoShop] = useState<Shop | null>(null);
  const [adminPreviewShopId, setAdminPreviewShopId] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(isSupabaseConfigured);

  const [shops, setShops] = useState<Shop[]>(initial.shops);
  const [activeShopSlug, setActiveShopSlug] = useState<string>('optivibe');
  const [extraShops, setExtraShops] = useState<number>(initial.extraShops);
  const [products, setProducts] = useState<Product[]>(initial.products);
  const [reviews, setReviews] = useState<ProductReview[]>(initial.reviews || []);
  const [inq, setInq] = useState<Inquiry[]>(() => {
    const mineIds = getMyInquiryIds();
    return initial.inq.map((q) => (mineIds.includes(q.id) ? { ...q, mine: true } : q));
  });
  const [lensTypes, setLensTypes] = useState<LensType[]>(initial.lensTypes);
  const [brands, setBrands] = useState<Brand[]>(initial.brands);
  const [extras, setExtras] = useState<ProtectionExtra[]>(initial.extras);
  const [plans, setPlans] = useState<Plan[]>(initial.plans);
  const [platformSettings, setPlatformSettings] = useState<PlatformSettings>(
    initial.platformSettings || PLATFORM_SETTINGS0
  );
  const [crmCustomers, setCrmCustomers] = useState<CrmCustomer[]>(
    initial.crmCustomers || CRM_CUSTOMERS0
  );
  const [payments, setPayments] = useState<PaymentRecord[]>(initial.payments);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>(initial.auditLogs);
  const [favByShop, setFavByShop] = useState<Record<string, string[]>>(() =>
    loadJsonMap<string[]>(FAV_STORAGE_KEY, { optivibe: ['p-1001'] })
  );
  const [cartByShop, setCartByShop] = useState<Record<string, CartItem[]>>(() =>
    loadJsonMap<CartItem[]>(CART_STORAGE_KEY, {})
  );

  const toastTimer = useRef<number | null>(null);
  const bcRef = useRef<BroadcastChannel | null>(null);
  const idbHydratedRef = useRef(false);
  const hasMutatedBeforeIdbRef = useRef(false);
  const productsRef = useRef<Product[]>(products);
  productsRef.current = products;
  const sessionRef = useRef<AuthSession | null>(session);
  sessionRef.current = session;
  const shopsRef = useRef<Shop[]>(shops);
  shopsRef.current = shops;
  const inqRef = useRef<Inquiry[]>(inq);
  inqRef.current = inq;
  const crmRef = useRef<CrmCustomer[]>(crmCustomers);
  crmRef.current = crmCustomers;
  const paymentsRef = useRef<PaymentRecord[]>(payments);
  paymentsRef.current = payments;
  const auditRef = useRef<AuditLog[]>(auditLogs);
  auditRef.current = auditLogs;
  const reviewsRef = useRef<ProductReview[]>(reviews);
  reviewsRef.current = reviews;
  const adminPreviewShopIdRef = useRef<string | null>(adminPreviewShopId);
  adminPreviewShopIdRef.current = adminPreviewShopId;

  const toast = useCallback((m: string) => {
    setTst(m);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setTst(null), 2800);
  }, []);

  const navigate = useCallback((path: string) => {
    const clean = path.startsWith('/') ? path : '/' + path;
    const current = window.location.pathname + window.location.search;
    if (current !== clean) {
      window.history.pushState({}, '', clean);
    }
    setRoute(clean);
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(window.location.pathname + window.location.search || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Hydrate full catalog & WebP frame assets from IndexedDB on startup
  useEffect(() => {
    let alive = true;
    idbLoadSnapshot<PersistedSnapshot>().then((idbSnap) => {
      idbHydratedRef.current = true;
      if (!alive || !idbSnap || hasMutatedBeforeIdbRef.current) return;
      if (!isSupabaseConfigured) {
        if (idbSnap.shops?.length) setShops(idbSnap.shops);
        if (idbSnap.products?.length) setProducts(idbSnap.products);
        if (idbSnap.reviews?.length) setReviews(idbSnap.reviews);
        if (idbSnap.crmCustomers?.length) setCrmCustomers(idbSnap.crmCustomers);
        if (idbSnap.inq?.length) {
          const mineIds = getMyInquiryIds();
          setInq(idbSnap.inq.map((q) => (mineIds.includes(q.id) ? { ...q, mine: true } : q)));
        }
        if (idbSnap.payments?.length) setPayments(idbSnap.payments);
        if (idbSnap.auditLogs?.length) setAuditLogs(idbSnap.auditLogs);
      }
      if (idbSnap.lensTypes?.length) setLensTypes(normalizeCatalogShopIds(idbSnap.lensTypes));
      if (idbSnap.brands?.length) setBrands(normalizeCatalogShopIds(idbSnap.brands));
      if (idbSnap.extras?.length) setExtras(normalizeCatalogShopIds(idbSnap.extras));
      if (idbSnap.plans?.length) setPlans(idbSnap.plans);
      if (idbSnap.platformSettings) {
        const ps = idbSnap.platformSettings;
        const lensesOn = Boolean(ps.enableLensesSystem ?? ps.enablePrescriptionLenses);
        const rawFrames = Array.isArray(ps.landingPreviewFrames) && ps.landingPreviewFrames.length ? ps.landingPreviewFrames : DEFAULT_LANDING_PREVIEW_FRAMES;
        const sanitizedFrames = rawFrames.map((f: any) => ({
          ...f,
          dimensions: typeof f.dimensions === 'string' ? f.dimensions.replace(/□/g, '-') : f.dimensions,
        }));
        setPlatformSettings({
          ...PLATFORM_SETTINGS0,
          ...ps,
          landingPreviewFrames: sanitizedFrames,
          enablePrescriptionLenses: lensesOn,
          enableLensesSystem: lensesOn,
          officialLensBrands:
            Array.isArray(ps.officialLensBrands) && ps.officialLensBrands.length
              ? ps.officialLensBrands
              : DEFAULT_OFFICIAL_LENS_BRANDS,
        });
      }
      if (typeof idbSnap.extraShops === 'number') setExtraShops(idbSnap.extraShops);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (idbHydratedRef.current) {
      hasMutatedBeforeIdbRef.current = true;
    }
    const snap: PersistedSnapshot = {
      shops,
      products,
      reviews,
      inq,
      crmCustomers,
      lensTypes,
      brands,
      extras,
      plans,
      platformSettings,
      payments,
      auditLogs,
      extraShops,
    };

    const timer = window.setTimeout(() => {
      void idbSaveSnapshot(snap);

      try {
        if (products.length <= 25) {
          bcRef.current?.postMessage({ type: 'SYNC_STATE', payload: snap });
        } else {
          bcRef.current?.postMessage({ type: 'RELOAD_IDB' });
        }
      } catch {
        // ignore cross-tab broadcast clone limits
      }
    }, 120);

    return () => window.clearTimeout(timer);
  }, [
    shops,
    products,
    reviews,
    inq,
    crmCustomers,
    lensTypes,
    brands,
    extras,
    plans,
    platformSettings,
    payments,
    auditLogs,
    extraShops,
  ]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const bc = new BroadcastChannel('optiverse_realtime');
    bcRef.current = bc;
    bc.onmessage = (ev) => {
      const applySnap = (p: PersistedSnapshot) => {
        setShops(p.shops);
        setProducts(p.products);
        if (p.reviews) setReviews(p.reviews);
        if (p.crmCustomers) setCrmCustomers(p.crmCustomers);
        if (p.platformSettings) {
          const ps = p.platformSettings;
          const lensesOn = Boolean(ps.enableLensesSystem ?? ps.enablePrescriptionLenses);
          setPlatformSettings({
            ...PLATFORM_SETTINGS0,
            ...ps,
            enablePrescriptionLenses: lensesOn,
            enableLensesSystem: lensesOn,
            officialLensBrands:
              Array.isArray(ps.officialLensBrands) && ps.officialLensBrands.length
                ? ps.officialLensBrands
                : DEFAULT_OFFICIAL_LENS_BRANDS,
          });
        }
        const mineIds = getMyInquiryIds();
        setInq(p.inq.map((q) => (mineIds.includes(q.id) ? { ...q, mine: true } : q)));
        setLensTypes(p.lensTypes);
        setBrands(p.brands);
        setExtras(p.extras);
        setPlans(p.plans);
        if (p.payments) setPayments(p.payments);
      };
      if (ev.data?.type === 'SYNC_STATE' && ev.data.payload) {
        applySnap(ev.data.payload as PersistedSnapshot);
      } else if (ev.data?.type === 'RELOAD_IDB') {
        void idbLoadSnapshot<PersistedSnapshot>().then((snap) => {
          if (snap) applySnap(snap);
        });
      }
    };
    return () => bc.close();
  }, []);

  // Resolve active shop based on route slug (/s/[slug], /shop/[slug] or /[slug]), merchant session, or fallback
  const routePath = route.split('?')[0];
  const isReservedRoute =
    routePath === '/' ||
    routePath.startsWith('/admin') ||
    routePath.startsWith('/merchant') ||
    routePath.startsWith('/stores') ||
    routePath.startsWith('/directory');

  const routeSlug = routePath.startsWith('/s/')
    ? routePath.slice(3).replace(/^\/+|\/+$/g, '').split('/')[0]
    : routePath.startsWith('/shop/')
    ? routePath.slice(6).replace(/^\/+|\/+$/g, '').split('/')[0]
    : !isReservedRoute
    ? routePath.slice(1).split('/')[0]
    : '';

  const fallbackShop: Shop = {
    id: '',
    name: '',
    slug: '',
    city: 'القاهرة',
    plan: 'الأساسية',
    status: 'pending',
    days: 0,
    price: 0,
    color: '#0284C7',
    wa: '',
    logo: '',
    exp: '',
    onboardingCompleted: false,
  };

  const userMerchantShop =
    session && session.role === 'merchant' && !adminPreviewShopId
      ? shops.find(
          (s) =>
            (session.shopId && s.id === session.shopId) ||
            (session.userId && s.ownerId === session.userId)
        )
      : undefined;
  const userHasShop = Boolean(userMerchantShop && userMerchantShop.id);

  const activeShop: Shop =
    adminPreviewShopId
      ? shops.find((s) => s.id === adminPreviewShopId) ||
        (demoShop?.id === adminPreviewShopId ? demoShop : fallbackShop)
      : (routeSlug ? shops.find((s) => s.slug === routeSlug) : undefined) ||
        (session && session.role === 'merchant'
          ? userMerchantShop || fallbackShop
          : shops.find((s) => s.slug === activeShopSlug) ||
            (session?.shopId ? shops.find((s) => s.id === session.shopId) : undefined) ||
            shops[0] ||
            fallbackShop);

  const currentShopKey = activeShop?.slug || 'optivibe';
  const fav = favByShop[currentShopKey] ?? (activeShop?.id === DEFAULT_SHOP_ID ? ['p-1001'] : []);
  const cart = cartByShop[currentShopKey] ?? [];

  const setFav: React.Dispatch<React.SetStateAction<string[]>> = useCallback(
    (updater) => {
      setFavByShop((prev) => {
        const cur = prev[currentShopKey] ?? (activeShop?.id === DEFAULT_SHOP_ID ? ['p-1001'] : []);
        const nextList = typeof updater === 'function' ? updater(cur) : updater;
        const next = { ...prev, [currentShopKey]: nextList };
        try {
          localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [activeShop?.id, currentShopKey]
  );

  const setCart: React.Dispatch<React.SetStateAction<CartItem[]>> = useCallback(
    (updater) => {
      setCartByShop((prev) => {
        const cur = prev[currentShopKey] ?? [];
        const nextList = typeof updater === 'function' ? updater(cur) : updater;
        const next = { ...prev, [currentShopKey]: nextList };
        try {
          localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [currentShopKey]
  );

  const seedCatalogForShop = useCallback(async (shopId: string, intoSupabase = true) => {
    const newLenses = LENS_TYPES0.map((item) => ({ ...item, shopId }));
    const newBrands = BRANDS0.map((item) => ({ ...item, shopId }));
    const newExtras = EXTRAS0.map((item) => ({ ...item, shopId }));

    setLensTypes((prev) => {
      if (prev.some((x) => x.shopId === shopId)) return prev;
      return [...prev, ...newLenses];
    });
    setBrands((prev) => {
      if (prev.some((x) => x.shopId === shopId)) return prev;
      return [...prev, ...newBrands];
    });
    setExtras((prev) => {
      if (prev.some((x) => x.shopId === shopId)) return prev;
      return [...prev, ...newExtras];
    });

    if (intoSupabase && supabase && sessionRef.current?.userId) {
      const [ltErr, brErr, exErr] = await Promise.all([
        supabase.from('lens_types').upsert(
          newLenses.map((l, idx) => ({
            id: l.id,
            shop_id: shopId,
            name_ar: l.name,
            name_en: l.en,
            description: l.desc,
            icon: l.icon,
            price: l.price,
            discount_pct: l.disc || 0,
            is_active: l.on !== false,
            sort_order: idx,
          }))
        ),
        supabase.from('brands').upsert(
          newBrands.map((b, idx) => ({
            id: b.id,
            shop_id: shopId,
            name_ar: b.name,
            name_en: b.en,
            price: b.price,
            discount_pct: b.disc || 0,
            is_active: b.on !== false,
            sort_order: idx,
          }))
        ),
        supabase.from('extras').upsert(
          newExtras.map((e, idx) => ({
            id: e.id,
            shop_id: shopId,
            name_ar: e.name,
            price: e.price,
            discount_pct: e.disc || 0,
            is_active: e.on !== false,
            sort_order: idx,
          }))
        ),
      ]);
      if (ltErr.error) logSupabaseError('seedCatalogForShop:lens_types', ltErr.error);
      if (brErr.error) logSupabaseError('seedCatalogForShop:brands', brErr.error);
      if (exErr.error) logSupabaseError('seedCatalogForShop:extras', exErr.error);
    }
  }, []);

  const mapDbShopRow = (r: any): Shop => {
    const localPrefs = readShopPrefsMap()[r.id] || {};
    return {
      id: r.id,
      ownerId: r.owner_id,
      ownerName: r.owner_name || undefined,
      ownerEmail: r.owner_email || undefined,
      name: r.name,
      city: r.city,
      governorate: r.governorate || r.city || 'القاهرة',
      address: r.address || '',
      mapsUrl: r.maps_url || '',
      onboardingCompleted: r.onboarding_completed !== false,
      enableDeliveryService: Boolean(r.enable_delivery_service),
      deliveryFee: typeof r.delivery_fee === 'number' ? r.delivery_fee : 60,
      deliveryAreas: r.delivery_areas || '',
      isFeatured: Boolean(r.is_featured),
      recall6mEnabled: r.recall_6m_enabled !== false,
      recall12mEnabled: r.recall_12m_enabled !== false,
      aiCreditsLimit:
        r.ai_credits_limit !== null && r.ai_credits_limit !== undefined && Number.isFinite(Number(r.ai_credits_limit))
          ? Number(r.ai_credits_limit)
          : 25,
      aiCreditsUsed:
        r.ai_credits_used !== null && r.ai_credits_used !== undefined && Number.isFinite(Number(r.ai_credits_used))
          ? Number(r.ai_credits_used)
          : 0,
      topupCredits:
        r.topup_credits !== null && r.topup_credits !== undefined && Number.isFinite(Number(r.topup_credits))
          ? Number(r.topup_credits)
          : 0,
      isDemoAdminStore: Boolean(r.is_demo_admin_store),
      planTier: r.plan_tier || 'basic',
      billingCycle: r.billing_cycle || 'monthly',
      slug: r.slug,
      plan: r.plan_name || 'الأساسية',
      price: typeof r.price === 'number' ? r.price : 0,
      status: Boolean(r.is_demo_admin_store) ? 'active' : (r.status || 'active'),
      days: typeof r.days_left === 'number' ? r.days_left : 14,
      trialEndsAt: r.trial_ends_at || undefined,
      expiresAt: r.expires_at || undefined,
      exp: r.expires_label || '',
      logo: r.logo,
      tagline: r.tagline || undefined,
      bannerImageUrl: r.banner_image_url || undefined,
      videoUrl: r.video_url || undefined,
      color: r.color,
      themeKey: r.theme_key || undefined,
      aiLogoGenerations: typeof r.ai_logo_generations === 'number' ? r.ai_logo_generations : undefined,
      wa: r.wa_phone,
      merchantLensConfigs: Array.isArray(r.merchant_lens_configs) ? r.merchant_lens_configs : undefined,
      groupColorsInStore: Boolean(r.group_colors_in_store),
      showColorSwatchesToCustomer: r.show_color_swatches_to_customer !== false,
      showStockCountToCustomer: Boolean(r.show_stock_count_to_customer),
      hideOutOfStockToCustomer: Boolean(r.hide_out_of_stock_to_customer),
      showBusinessHoursBar: Boolean(r.show_business_hours_bar),
      workingHoursStart: r.working_hours_start || '10:00',
      workingHoursEnd: r.working_hours_end || '22:00',
      reminderReviewHours: typeof r.reminder_review_hours === 'number' ? r.reminder_review_hours : 24,
      reminderMaintenanceMonths: typeof r.reminder_maintenance_months === 'number' ? r.reminder_maintenance_months : 4,
      reminderExamMonths: typeof r.reminder_exam_months === 'number' ? r.reminder_exam_months : 12,
      reminderMode: r.reminder_mode === 'manual' ? 'manual' : 'auto',
      reminderNotificationsEnabled:
        typeof r.reminder_notifications_enabled === 'boolean'
          ? r.reminder_notifications_enabled
          : Boolean(localPrefs.reminderNotificationsEnabled),
      promoBannerEnabled:
        typeof r.promo_banner_enabled === 'boolean'
          ? r.promo_banner_enabled
          : Boolean(localPrefs.promoBannerEnabled),
      promoBannerText:
        typeof r.promo_banner_text === 'string'
          ? r.promo_banner_text
          : localPrefs.promoBannerText || '',
    };
  };

  const mapDbProductRows = (prods: any[], imgs: any[]): Product[] => {
    const imgMap = new Map<string, ProductImage[]>();
    imgs.forEach((im: any) => {
      const list = imgMap.get(im.product_id) || [];
      list.push({
        id: im.id,
        productId: im.product_id,
        angleYaw: im.angle_yaw,
        label: im.label,
        imageUrl: im.image_url,
        originalImageUrl: im.original_image_url || undefined,
        lensMaskUrl: im.lens_mask_url || undefined,
        kind: im.kind === 'gallery' ? 'gallery' : 'front_tryon',
        sortOrder: im.sort_order,
      });
      imgMap.set(im.product_id, list);
    });

    return prods.map((r: any) => {
      const pImgs = imgMap.get(r.id) || [];
      const colorsList =
        Array.isArray(r.frame_colors) && r.frame_colors.length
          ? r.frame_colors
          : Array.isArray(r.available_colors) && r.available_colors.length
          ? r.available_colors
          : [r.frame_color];
      const resolvedModel3d = r.model_3d_url || r.glb_url || undefined;
      const resolvedTryonMode =
        r.tryon_mode === '3d' || r.tryon_mode === '2d'
          ? r.tryon_mode
          : resolvedModel3d
          ? '3d'
          : '2d';
      const resolvedProcessed = r.processed_image || pImgs[0]?.imageUrl || undefined;
      const resolvedAdditional: string[] = Array.isArray(r.additional_images)
        ? r.additional_images
        : pImgs.filter((im) => im.kind === 'gallery').map((im) => im.imageUrl);

      return {
        id: r.id,
        shopId: r.shop_id,
        code: r.code,
        name: r.name,
        description: r.description || '',
        type: r.type,
        cat: r.cat,
        frameType: r.frame_type || undefined,
        subCategory: r.sub_category || undefined,
        price: r.price,
        salePrice: typeof r.sale_price === 'number' ? r.sale_price : undefined,
        disc: r.discount_pct || 0,
        frame: r.frame_color,
        lens: r.lens_color,
        tryonMode: resolvedTryonMode,
        processedImage: resolvedProcessed,
        imagePath: r.image_path || undefined,
        frontCatalogPath: r.front_catalog_path || undefined,
        sideImagePath: r.side_image_path || undefined,
        clipOnImagePath: r.clip_on_image_path || undefined,
        clipOnFrontCatalogPath: r.clip_on_front_catalog_path || undefined,
        clipOnSideImagePath: r.clip_on_side_image_path || undefined,
        aspectRatio: typeof r.aspect_ratio === 'number' ? r.aspect_ratio : undefined,
        lensWidthMm: typeof r.lens_width_mm === 'number' ? r.lens_width_mm : undefined,
        bridgeWidthMm: typeof r.bridge_width_mm === 'number' ? r.bridge_width_mm : undefined,
        templeLengthMm: typeof r.temple_length_mm === 'number' ? r.temple_length_mm : undefined,
        totalFrameWidthMm: typeof r.total_frame_width_mm === 'number' ? r.total_frame_width_mm : undefined,
        frameHexColor: r.frame_hex_color || undefined,
        frameOpacity: typeof r.frame_opacity === 'number' ? r.frame_opacity : undefined,
        additionalImages: resolvedAdditional,
        model3dUrl: resolvedModel3d,
        modelCalibration:
          r.model_calibration && typeof r.model_calibration === 'object' ? r.model_calibration : {},
        frameShapeTag: r.model_calibration?.frameShapeTag || undefined,
        isPatterned: typeof r.model_calibration?.isPatterned === 'boolean' ? r.model_calibration.isPatterned : undefined,
        colorFamily: r.model_calibration?.colorFamily || undefined,
        modelCode: r.model_calibration?.modelCode || undefined,
        createdAt: r.created_at || undefined,
        frameColors: colorsList,
        availableColors: colorsList,
        availableSizes:
          Array.isArray(r.available_sizes) && r.available_sizes.length
            ? r.available_sizes
            : ['Small', 'Medium', 'Large'],
        shapes: r.shapes || ['oval', 'round'],
        glbUrl: resolvedModel3d,
        images: pImgs,
        isPublished: r.is_published !== false,
        isDeleted: r.is_deleted,
        stock: typeof r.stock === 'number' ? r.stock : (typeof r.model_calibration?.stock === 'number' ? r.model_calibration.stock : 1),
        isNewCollection: typeof r.is_new_collection === 'boolean' ? r.is_new_collection : Boolean(r.model_calibration?.isNewCollection),
        newCollectionUntil: r.new_collection_until || r.model_calibration?.newCollectionUntil || undefined,
      };
    });
  };

  const mapDbInquiryRow = (r: any, mineIds: string[]): Inquiry => ({
    id: r.ref_code || r.id,
    shopId: r.shop_id,
    kind: r.kind,
    cust: r.customer_name,
    phone: r.phone,
    frameName: r.frame_name,
    type: r.frame_type,
    frame: r.frame_color,
    lens: r.lens_color,
    lensName: r.lens_name,
    brandName: r.brand_name,
    extrasTxt: r.extras_txt,
    fp: r.frame_price,
    lensPrice: r.lens_price,
    add: r.add_price,
    price: r.initial_price,
    final: r.final_price || undefined,
    img: r.rx_image_url,
    pd: r.pd || '',
    notes: r.notes || '',
    status: r.status,
    alt: r.alt_to || undefined,
    altFrom: r.alt_from || undefined,
    stage: r.stage,
    pay: r.payment_method || undefined,
    rxn: Number(r.rxn || 0),
    time: r.created_at
      ? new Date(r.created_at).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
      : 'الآن',
    mine: mineIds.includes(r.ref_code || r.id),
  });

  const mapDbCrmRow = (c: any): CrmCustomer => ({
    id: c.id,
    shopId: c.shop_id,
    customerName: c.customer_name,
    phone: c.phone,
    productId: c.product_id || undefined,
    productName: c.product_name || 'نظارة',
    lensSummary: c.lens_summary || '',
    pd: c.pd || '',
    orderDate: c.order_date,
    pricePaid: typeof c.price_paid === 'number' ? c.price_paid : undefined,
    rating: typeof c.rating === 'number' ? c.rating : undefined,
    reviewComment: c.review_comment || undefined,
    recallReviewSentAt: c.recall_review_sent_at || undefined,
    recall6mSentAt: c.recall_6m_sent_at || undefined,
    recall12mSentAt: c.recall_12m_sent_at || undefined,
    notes: c.notes || '',
  });

  const mapDbPaymentRow = (r: any): PaymentRecord => ({
    id: r.invoice_no || r.id,
    shopId: r.shop_id || undefined,
    shopName: r.shop_name,
    amount: r.amount,
    method: r.method,
    referenceNo: r.reference_no || undefined,
    status: r.status,
    date: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
  });

  const mapDbAuditRow = (a: any): AuditLog => ({
    id: a.id,
    actorRole: a.actor_role || 'merchant',
    shopId: a.shop_id || undefined,
    action: a.action,
    details: a.details || '',
    createdAt: a.created_at
      ? new Date(a.created_at).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
      : 'الآن',
  });

  const mapDbReviewRow = (rv: any): ProductReview => ({
    id: rv.id,
    productId: rv.product_id,
    shopId: rv.shop_id,
    authorName: rv.author_name,
    rating: Number(rv.rating || 5),
    comment: rv.comment,
    createdAt: rv.created_at,
  });

  const applyPlatformSettingsAndPlans = useCallback((settingsData: any, plansData?: any[]) => {
    if (settingsData) {
      const sRow = settingsData as any;
      const dbPlans: Plan[] = Array.isArray(sRow.plans) && sRow.plans.length ? sRow.plans : PLANS0;
      const lensesFlag = Boolean(sRow.enable_lenses_system ?? sRow.enable_prescription_lenses);
      setPlatformSettings({
        enablePrescriptionLenses: lensesFlag,
        enableLensesSystem: lensesFlag,
        allowMerchantLensBrandingToggle: Boolean(sRow.allow_merchant_lens_branding_toggle),
        enableSponsoredSuppliers: Boolean(sRow.enable_sponsored_suppliers),
        enableStoresDirectory: Boolean(sRow.enable_stores_directory),
        landingPreviewFrames: (
          Array.isArray(sRow.landing_preview_frames) && sRow.landing_preview_frames.length
            ? sRow.landing_preview_frames
            : DEFAULT_LANDING_PREVIEW_FRAMES
        ).map((f: any) => ({
          ...f,
          dimensions: typeof f.dimensions === 'string' ? f.dimensions.replace(/□/g, '-') : f.dimensions,
        })),
        officialLensBrands:
          Array.isArray(sRow.official_lens_brands) && sRow.official_lens_brands.length
            ? sRow.official_lens_brands
            : DEFAULT_OFFICIAL_LENS_BRANDS,
        plans: dbPlans,
        annualDiscountMonths: Number(sRow.annual_discount_months ?? 2),
        trialDays: Number(sRow.trial_days ?? 14),
        trialMaxProducts: Number(sRow.trial_max_products ?? 20),
        trialAiCredits: Number(sRow.trial_ai_credits ?? 25),
        topupPackFrames: Number(sRow.topup_pack_frames ?? 50),
        topupPackPrice: Number(sRow.topup_pack_price ?? 300),
        sponsoredSuppliers: Array.isArray(sRow.sponsored_suppliers) ? sRow.sponsored_suppliers : [],
      });
      setPlans(dbPlans);
    } else if (plansData?.length) {
      setPlans(
        plansData.map((r: any, idx: number) => ({
          id: r.id,
          tierKey: r.tier_key || (idx === 0 ? 'basic' : idx === 1 ? 'pro' : 'premium'),
          name: r.name,
          price: r.price,
          maxProducts: r.max_products || (idx === 0 ? 100 : idx === 1 ? 200 : 300),
          monthlyAiCredits: r.monthly_ai_credits || (idx === 0 ? 110 : idx === 1 ? 220 : 330),
          turboUploadEnabled: Boolean(r.turbo_upload_enabled ?? idx > 0),
          cameraPdRulerEnabled: Boolean(r.camera_pd_ruler_enabled ?? idx > 0),
          featuredBoostEnabled: Boolean(r.featured_boost_enabled ?? idx > 1),
          on: r.is_active,
          feats: r.features || [],
        }))
      );
    }
  }, []);

  const fetchSettingsAndPlans = useCallback(async (force = false) => {
    if (!supabase) return;
    if (force) {
      invalidateCache('settings:');
      invalidateCache('plans:');
    }
    const [settingsRes, plansRes] = await Promise.all([
      cachedQuery('settings:default', async () => {
        const res = await supabase!
          .from('platform_settings')
          .select(PLATFORM_SETTINGS_COLS)
          .eq('id', 'default')
          .maybeSingle();
        if (res.error) {
          return supabase!
            .from('platform_settings')
            .select(PLATFORM_SETTINGS_CORE_COLS)
            .eq('id', 'default')
            .maybeSingle();
        }
        return res;
      }),
      cachedQuery('plans:all', async () =>
        supabase!.from('plans').select(PLAN_COLS).order('sort_order', { ascending: true })
      ),
    ]);
    if (settingsRes.error) logSupabaseError('fetchSettingsAndPlans:platform_settings', settingsRes.error);
    if (plansRes.error) logSupabaseError('fetchSettingsAndPlans:plans', plansRes.error);
    applyPlatformSettingsAndPlans(settingsRes.data, plansRes.data || undefined);
  }, [applyPlatformSettingsAndPlans]);

  const fetchScopedCatalog = useCallback(async (shopId: string, force = false) => {
    if (!supabase || !shopId) return;
    if (force) invalidateCache(`catalog:${shopId}`);
    const [ltRes, brRes, exRes] = await cachedQuery(`catalog:${shopId}`, async () =>
      Promise.all([
        supabase!.from('lens_types').select(LENS_TYPE_COLS).eq('shop_id', shopId).order('sort_order', { ascending: true }),
        supabase!.from('brands').select(BRAND_COLS).eq('shop_id', shopId).order('sort_order', { ascending: true }),
        supabase!.from('extras').select(EXTRA_COLS).eq('shop_id', shopId).order('sort_order', { ascending: true }),
      ])
    );
    if (ltRes.error) logSupabaseError('fetchScopedCatalog:lens_types', ltRes.error);
    if (brRes.error) logSupabaseError('fetchScopedCatalog:brands', brRes.error);
    if (exRes.error) logSupabaseError('fetchScopedCatalog:extras', exRes.error);
    if (ltRes.data?.length) {
      setLensTypes((prev) => [
        ...prev.filter((x) => x.shopId !== shopId),
        ...ltRes.data!.map((r: any) => ({
          id: r.id,
          shopId: r.shop_id,
          name: r.name_ar,
          en: r.name_en,
          desc: r.description,
          icon: r.icon,
          price: r.price,
          disc: r.discount_pct || 0,
          on: r.is_active ?? true,
        })),
      ]);
    }
    if (brRes.data?.length) {
      setBrands((prev) => [
        ...prev.filter((x) => x.shopId !== shopId),
        ...brRes.data!.map((r: any) => ({
          id: r.id,
          shopId: r.shop_id,
          name: r.name_ar,
          en: r.name_en,
          origin: r.origin,
          logo: r.logo,
          warrantyYears: r.warranty_years,
          price: r.price,
          disc: r.discount_pct || 0,
          on: r.is_active ?? true,
        })),
      ]);
    }
    if (exRes.data?.length) {
      setExtras((prev) => [
        ...prev.filter((x) => x.shopId !== shopId),
        ...exRes.data!.map((r: any) => ({
          id: r.id,
          shopId: r.shop_id,
          name: r.name_ar,
          desc: r.description,
          price: r.price,
          disc: r.discount_pct || 0,
          icon: r.icon,
          on: r.is_active ?? true,
        })),
      ]);
    }
  }, []);

  const mergeProductsState = useCallback((incoming: Product[]) => {
    if (!incoming.length) return;
    setProducts((prev) => {
      const map = new Map<string, Product>();
      for (const p of prev) map.set(p.id, p);
      for (const p of incoming) {
        const existing = map.get(p.id);
        map.set(
          p.id,
          existing && existing.images?.length && !p.images?.length
            ? { ...p, images: existing.images, additionalImages: existing.additionalImages }
            : p
        );
      }
      return Array.from(map.values());
    });
  }, []);

  // Paginated Fetchers (range + deterministic ordering + count on page 0 only + 60s cache)
  const fetchStorefrontProductsPage = useCallback(
    async ({
      shopId,
      page,
      pageSize = 24,
      search = '',
      cat = 'all',
    }: {
      shopId: string;
      page: number;
      pageSize?: number;
      search?: string;
      cat?: string;
    }): Promise<PaginatedResult<Product>> => {
      const cleanSearch = search.trim();
      if (!supabase) {
        const filtered = productsRef.current
          .filter((p) => p.shopId === shopId && !p.isDeleted && p.isPublished !== false)
          .filter((p) => {
            if (cleanSearch) {
              const q = cleanSearch.toLowerCase();
              if (!p.name.toLowerCase().includes(q) && !(p.code || '').toLowerCase().includes(q)) return false;
            }
            if (cat && cat !== 'all') {
              const catStr = String(cat);
              const rawCat = String(p.cat || '');
              const rawSub = String(p.subCategory || '');
              if (catStr === 'offers') return (p.disc || 0) > 0 || (typeof p.salePrice === 'number' && p.salePrice > 0 && p.salePrice < p.price);
              if (catStr === 'new_arrivals') return Boolean(p.isNewCollection);
              if (catStr === 'reading') return rawCat === 'reading' || rawSub === 'reading' || rawSub === 'optical';
              if (catStr === 'kids') return rawCat === 'kids' || rawSub === 'kids_optical' || rawSub === 'kids_sun' || p.frameType === 'kids';
              if (catStr === 'metal') return p.frameType === 'metal' || p.modelCalibration?.material === 'metal' || p.type === 'rimless' || (p.type || '').includes('معدن');
              if (catStr === 'plastic') return (p.type || '').includes('بلاستيك');
              if (catStr === 'titanium') return (p.type || '').includes('تيتانيوم');
              if (catStr === 'rimless') return p.type === 'rimless' || (p.type || '').includes('بدون إطار');
              if (catStr === 'prescription') return p.frameType === 'prescription' || rawCat === 'prescription' || ((p.cat === 'med' || p.cat === 'safe') && p.type !== 'rimless');
              if (catStr === 'sunglasses') return p.frameType === 'sunglasses' || rawCat === 'sunglasses' || p.cat === 'sun';
              if (catStr === 'clip_on') return p.frameType === 'clip_on' || rawCat === 'clip_on';
            }
            return true;
          });
        const from = page * pageSize;
        const rows = filtered.slice(from, from + pageSize);
        return {
          rows,
          totalCount: page === 0 ? filtered.length : null,
          hasMore: from + pageSize < filtered.length,
        };
      }

      const key = `products:storefront:${shopId}:p=${page}:s=${pageSize}:q=${cleanSearch}:c=${cat}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('products')
            .select(cols, page === 0 ? { count: 'exact' } : undefined)
            .eq('shop_id', shopId)
            .eq('is_deleted', false)
            .eq('is_published', true);
          if (cleanSearch) {
            const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
            if (safeQ) q = q.or(`name.ilike.%${safeQ}%,code.ilike.%${safeQ}%,model_code.ilike.%${safeQ}%`);
          }
          if (cat && cat !== 'all') {
            if (cat === 'offers') q = q.gt('discount_pct', 0);
            else if (cat === 'new_arrivals') q = q.eq('is_new_collection', true);
            else if (cat === 'reading') q = q.or('cat.eq.reading,sub_category.eq.reading');
            else if (cat === 'kids') q = q.or('cat.eq.kids,sub_category.eq.kids,frame_type.eq.kids');
            else if (cat === 'metal') q = q.or('frame_type.eq.metal,type.eq.rimless,type.ilike.%معدن%');
            else if (cat === 'plastic') q = q.ilike('type', '%بلاستيك%');
            else if (cat === 'titanium') q = q.ilike('type', '%تيتانيوم%');
            else if (cat === 'rimless') q = q.or('type.eq.rimless,type.ilike.%بدون إطار%');
            else if (cat === 'prescription') q = q.or('frame_type.eq.prescription,cat.eq.prescription,cat.eq.med,cat.eq.safe');
            else if (cat === 'sunglasses') q = q.or('frame_type.eq.sunglasses,cat.eq.sunglasses,cat.eq.sun');
            else if (cat === 'clip_on') q = q.or('frame_type.eq.clip_on,cat.eq.clip_on');
          }
          return q
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to);
        };

        let res = await buildQuery(PRODUCT_LIST_COLS);
        if (res.error) {
          res = await buildQuery(PRODUCT_LIST_CORE_COLS);
        }
        if (res.error) {
          logSupabaseError('fetchStorefrontProductsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل المنتجات'));
        }
        const rows = mapDbProductRows(res.data || [], []);
        mergeProductsState(rows);
        const totalCount = page === 0 ? res.count ?? rows.length : null;
        return {
          rows,
          totalCount,
          hasMore: rows.length === pageSize,
        };
      });
    },
    [mergeProductsState]
  );

  const fetchProductDetails = useCallback(async (productId: string, shopId?: string) => {
    if (!supabase || !productId) {
      const existing = productsRef.current.find((p) => p.id === productId);
      return {
        images: existing?.images || [],
        reviews: reviewsRef.current.filter((r) => r.productId === productId),
      };
    }
    return cachedQuery(`products:detail:${productId}`, async () => {
      const [imgsRes, revRes] = await Promise.all([
        supabase!
          .from('product_images')
          .select(PRODUCT_IMAGE_COLS)
          .eq('product_id', productId)
          .order('sort_order', { ascending: true }),
        supabase!
          .from('frame_reviews')
          .select(REVIEW_COLS)
          .eq('product_id', productId)
          .order('created_at', { ascending: false }),
      ]);
      if (imgsRes.error) logSupabaseError('fetchProductDetails:product_images', imgsRes.error);
      if (revRes.error) logSupabaseError('fetchProductDetails:frame_reviews', revRes.error);
      const mappedImgs: ProductImage[] = (imgsRes.data || []).map((im: any) => ({
        id: im.id,
        productId: im.product_id,
        angleYaw: im.angle_yaw,
        label: im.label,
        imageUrl: im.image_url,
        originalImageUrl: im.original_image_url || undefined,
        lensMaskUrl: im.lens_mask_url || undefined,
        kind: im.kind === 'gallery' ? 'gallery' : 'front_tryon',
        sortOrder: im.sort_order,
      }));
      const mappedRevs = (revRes.data || []).map(mapDbReviewRow);
      if (mappedImgs.length > 0) {
        setProducts((prev) =>
          prev.map((p) => {
            if (p.id !== productId) return p;
            const galleryUrls = mappedImgs.filter((im) => im.kind === 'gallery').map((im) => im.imageUrl);
            return {
              ...p,
              images: mappedImgs,
              additionalImages: galleryUrls.length ? galleryUrls : p.additionalImages,
            };
          })
        );
      }
      if (mappedRevs.length > 0 || shopId) {
        setReviews((prev) => [...mappedRevs, ...prev.filter((r) => r.productId !== productId)]);
      }
      return { images: mappedImgs, reviews: mappedRevs };
    });
  }, []);

  const fetchPublicShopBySlug = useCallback(async (rawSlug: string, force = false): Promise<Shop | null> => {
    const cleanSlug = (rawSlug || '').trim();
    if (!cleanSlug) return null;

    if (!supabase) {
      const localMatch = shopsRef.current.find((s) => s.slug === cleanSlug) || null;
      if (localMatch) {
        setActiveShopSlug(localMatch.slug);
      }
      return localMatch;
    }

    const cacheKey = `shops:public:${cleanSlug}`;
    if (force) invalidateCache(cacheKey);

    const mappedShop = await cachedQuery<Shop | null>(cacheKey, async () => {
      const r = await supabase!
        .from('shops_public')
        .select(SHOPS_PUBLIC_COLS)
        .eq('slug', cleanSlug)
        .maybeSingle();
      if (r.error) {
        logSupabaseError('storefront:shops_public', r.error);
        throw new Error(formatSupabaseError(r.error, 'تعذّر تحميل بيانات المتجر حالياً'));
      }
      if (!r.data) return null;
      const mapped = mapDbShopRow(r.data);
      return {
        ...mapped,
        status: mapped.isDemoAdminStore ? 'active' : mapped.status,
      };
    });

    if (mappedShop) {
      setShops((prev) => {
        const existing = prev.find((s) => s.id === mappedShop.id);
        const merged: Shop = existing
          ? {
              ...existing,
              ...mappedShop,
              status: mappedShop.isDemoAdminStore ? 'active' : mappedShop.status,
            }
          : mappedShop;
        return [merged, ...prev.filter((s) => s.id !== mappedShop.id)];
      });
      setActiveShopSlug(mappedShop.slug);
    }

    return mappedShop;
  }, []);

  const fetchPublicProductById = useCallback(
    async (rawProductId: string, shopId?: string): Promise<Product | null> => {
      const productId = (rawProductId || '').trim();
      if (!productId) return null;

      if (!supabase) {
        return (
          productsRef.current.find(
            (p) =>
              p.id === productId &&
              (!shopId || p.shopId === shopId) &&
              !p.isDeleted &&
              p.isPublished !== false
          ) || null
        );
      }

      const cacheKey = `products:public_single:${shopId || 'any'}:${productId}`;
      const mapped = await cachedQuery<Product | null>(cacheKey, async () => {
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('products')
            .select(cols)
            .eq('id', productId)
            .eq('is_deleted', false)
            .eq('is_published', true);
          if (shopId) {
            q = q.eq('shop_id', shopId);
          }
          return q.maybeSingle();
        };

        let res = await buildQuery(PRODUCT_LIST_COLS);
        if (res.error) {
          res = await buildQuery(PRODUCT_LIST_CORE_COLS);
        }
        if (res.error) {
          logSupabaseError('fetchPublicProductById', res.error);
          return null;
        }
        if (!res.data) return null;
        const rows = mapDbProductRows([res.data], []);
        return rows[0] || null;
      });

      if (mapped) {
        mergeProductsState([mapped]);
      }
      return mapped;
    },
    [mergeProductsState]
  );

  const fetchDirectoryShopsPage = useCallback(
    async ({
      page,
      pageSize = 25,
      search = '',
      gov = 'الكل',
    }: {
      page: number;
      pageSize?: number;
      search?: string;
      gov?: string;
    }): Promise<PaginatedResult<Shop>> => {
      const cleanSearch = search.trim();
      if (!supabase) {
        const eligible = shopsRef.current
          .filter((s) => s.status !== 'paused' && s.status !== 'expired' && s.status !== 'pending' && !s.isDemoAdminStore)
          .filter((s) => {
            if (gov !== 'الكل' && (s.governorate || s.city) !== gov) return false;
            if (cleanSearch) {
              const q = cleanSearch.toLowerCase();
              return (
                s.name.toLowerCase().includes(q) ||
                (s.governorate || '').toLowerCase().includes(q) ||
                (s.city || '').toLowerCase().includes(q) ||
                (s.address || '').toLowerCase().includes(q)
              );
            }
            return true;
          });
        const from = page * pageSize;
        const rows = eligible.slice(from, from + pageSize);
        return { rows, totalCount: page === 0 ? eligible.length : null, hasMore: from + pageSize < eligible.length };
      }

      const key = `shops:directory:p=${page}:s=${pageSize}:q=${cleanSearch}:g=${gov}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('shops_public')
            .select(cols, page === 0 ? { count: 'exact' } : undefined)
            .in('status', ['active', 'trial', 'soon'])
            .eq('is_demo_admin_store', false);
          if (gov && gov !== 'الكل') {
            const safeGov = gov.replace(/[,()]/g, ' ').trim();
            if (safeGov) {
              q = q.or(`governorate.eq.${safeGov},city.eq.${safeGov}`);
            }
          }
          if (cleanSearch) {
            const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
            if (safeQ) {
              q = q.or(`name.ilike.%${safeQ}%,city.ilike.%${safeQ}%,governorate.ilike.%${safeQ}%,address.ilike.%${safeQ}%`);
            }
          }
          return q
            .order('is_featured', { ascending: false })
            .order('name', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to);
        };

        const res = await buildQuery(SHOPS_PUBLIC_COLS);
        if (res.error) {
          logSupabaseError('fetchDirectoryShopsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل دليل المحلات'));
        }
        const rows = (res.data || []).map(mapDbShopRow);
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchMerchantProductsPage = useCallback(
    async ({
      shopId,
      page,
      pageSize = 24,
      search = '',
      invFilter = 'all',
    }: {
      shopId: string;
      page: number;
      pageSize?: number;
      search?: string;
      invFilter?: 'all' | 'in_stock' | 'low' | 'out' | 'hidden';
    }): Promise<PaginatedResult<Product>> => {
      const cleanSearch = search.trim();
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !sessionRef.current?.userId || !liveSess?.user) {
        const filtered = productsRef.current
          .filter((p) => p.shopId === shopId && !p.isDeleted)
          .filter((p) => {
            if (cleanSearch) {
              const q = cleanSearch.toLowerCase();
              if (!p.name.toLowerCase().includes(q) && !(p.code || '').toLowerCase().includes(q)) return false;
            }
            const qty = p.stock !== undefined ? p.stock : 1;
            if (invFilter === 'in_stock') return qty > 2;
            if (invFilter === 'low') return qty > 0 && qty <= 2;
            if (invFilter === 'out') return qty === 0;
            if (invFilter === 'hidden') return p.isPublished === false;
            return true;
          });
        const from = page * pageSize;
        const rows = filtered.slice(from, from + pageSize);
        return { rows, totalCount: page === 0 ? filtered.length : null, hasMore: from + pageSize < filtered.length };
      }

      const key = `products:merchant:${shopId}:p=${page}:s=${pageSize}:q=${cleanSearch}:f=${invFilter}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('products')
            .select(cols, page === 0 ? { count: 'exact' } : undefined)
            .eq('shop_id', shopId)
            .eq('is_deleted', false);
          if (cleanSearch) {
            const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
            if (safeQ) q = q.or(`name.ilike.%${safeQ}%,code.ilike.%${safeQ}%`);
          }
          if (invFilter === 'hidden') q = q.eq('is_published', false);
          else if (invFilter === 'out') q = q.eq('stock', 0);
          else if (invFilter === 'low') q = q.gt('stock', 0).lte('stock', 2);
          else if (invFilter === 'in_stock') q = q.gt('stock', 2);
          return q
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to);
        };

        let res = await buildQuery(PRODUCT_LIST_COLS);
        if (res.error) {
          res = await buildQuery(PRODUCT_LIST_CORE_COLS);
        }
        if (res.error) {
          logSupabaseError('fetchMerchantProductsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل نظارات المتجر'));
        }
        const rows = mapDbProductRows(res.data || [], []);
        mergeProductsState(rows);
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    [mergeProductsState]
  );

  const fetchMerchantInquiriesPage = useCallback(
    async ({
      shopId,
      page,
      pageSize = 25,
      search = '',
    }: {
      shopId: string;
      page: number;
      pageSize?: number;
      search?: string;
    }): Promise<PaginatedResult<Inquiry>> => {
      const cleanSearch = search.trim();
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !sessionRef.current?.userId || !liveSess?.user) {
        const filtered = inqRef.current
          .filter((x) => x.shopId === shopId)
          .filter((x) => {
            if (!cleanSearch) return true;
            const q = cleanSearch.toLowerCase();
            return (
              x.cust.toLowerCase().includes(q) ||
              (x.phone || '').includes(cleanSearch) ||
              (x.id || '').toLowerCase().includes(q)
            );
          });
        const from = page * pageSize;
        const rows = filtered.slice(from, from + pageSize);
        return { rows, totalCount: page === 0 ? filtered.length : null, hasMore: from + pageSize < filtered.length };
      }

      const key = `inquiries:merchant:${shopId}:p=${page}:s=${pageSize}:q=${cleanSearch}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        let q = supabase!
          .from('inquiries')
          .select(INQUIRY_COLS, page === 0 ? { count: 'exact' } : undefined)
          .eq('shop_id', shopId);
        if (cleanSearch) {
          const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
          if (safeQ) q = q.or(`customer_name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%,ref_code.ilike.%${safeQ}%`);
        }
        const res = await q
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to);
        if (res.error) {
          logSupabaseError('fetchMerchantInquiriesPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل الطلبات'));
        }
        const mineIds = getMyInquiryIds();
        const rows = (res.data || []).map((r: any) => mapDbInquiryRow(r, mineIds));
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchMerchantCrmPage = useCallback(
    async ({
      shopId,
      page,
      pageSize = 25,
      search = '',
    }: {
      shopId: string;
      page: number;
      pageSize?: number;
      search?: string;
    }): Promise<PaginatedResult<CrmCustomer>> => {
      const cleanSearch = search.trim();
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !sessionRef.current?.userId || !liveSess?.user) {
        const filtered = crmRef.current
          .filter((c) => c.shopId === shopId)
          .filter((c) => {
            if (!cleanSearch) return true;
            const q = cleanSearch.toLowerCase();
            return (
              c.customerName.toLowerCase().includes(q) ||
              (c.phone || '').includes(cleanSearch) ||
              (c.productName || '').toLowerCase().includes(q)
            );
          });
        const from = page * pageSize;
        const rows = filtered.slice(from, from + pageSize);
        return { rows, totalCount: page === 0 ? filtered.length : null, hasMore: from + pageSize < filtered.length };
      }

      const key = `crm:merchant:${shopId}:p=${page}:s=${pageSize}:q=${cleanSearch}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('crm_customers')
            .select(cols, page === 0 ? { count: 'exact' } : undefined)
            .eq('shop_id', shopId);
          if (cleanSearch) {
            const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
            if (safeQ) q = q.or(`customer_name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%,product_name.ilike.%${safeQ}%`);
          }
          return q
            .order('order_date', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to);
        };
        let res = await buildQuery(CRM_COLS);
        if (res.error) res = await buildQuery(CRM_CORE_COLS);
        if (res.error) {
          logSupabaseError('fetchMerchantCrmPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل سجل العملاء'));
        }
        const rows = (res.data || []).map(mapDbCrmRow);
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchAdminShopsPage = useCallback(
    async ({
      page,
      pageSize = 25,
      search = '',
      statusFilter = 'all',
    }: {
      page: number;
      pageSize?: number;
      search?: string;
      statusFilter?: string;
    }): Promise<PaginatedResult<Shop>> => {
      const cleanSearch = search.trim();
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !isAdminRole(sessionRef.current?.role) || !liveSess?.user) {
        const filtered = shopsRef.current.filter((s) => {
          if (statusFilter !== 'all') {
            if (statusFilter === 'pending' && s.status !== 'pending') return false;
            if (statusFilter === 'paused' && s.status !== 'paused' && s.status !== 'expired') return false;
            if (statusFilter === 'trial' && s.status !== 'trial') return false;
            if (statusFilter === 'active' && s.status !== 'active') return false;
            if (statusFilter === 'soon' && s.status !== 'soon') return false;
          }
          if (cleanSearch) {
            const q = cleanSearch.toLowerCase();
            return (
              s.name.toLowerCase().includes(q) ||
              (s.city || '').toLowerCase().includes(q) ||
              (s.governorate || '').toLowerCase().includes(q) ||
              (s.ownerName || '').toLowerCase().includes(q) ||
              (s.slug || '').toLowerCase().includes(q)
            );
          }
          return true;
        });
        const from = page * pageSize;
        const rows = filtered.slice(from, from + pageSize);
        return { rows, totalCount: page === 0 ? filtered.length : null, hasMore: from + pageSize < filtered.length };
      }

      const key = `shops:admin:p=${page}:s=${pageSize}:q=${cleanSearch}:f=${statusFilter}`;
      return cachedQuery(key, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const buildQuery = (cols: string) => {
          let q = supabase!
            .from('shops')
            .select(cols, page === 0 ? { count: 'exact' } : undefined);
          if (statusFilter !== 'all') {
            if (statusFilter === 'paused') q = q.in('status', ['paused', 'expired']);
            else q = q.eq('status', statusFilter);
          }
          if (cleanSearch) {
            const safeQ = cleanSearch.replace(/[,()]/g, ' ').trim();
            if (safeQ) {
              q = q.or(
                `name.ilike.%${safeQ}%,city.ilike.%${safeQ}%,governorate.ilike.%${safeQ}%,owner_name.ilike.%${safeQ}%,slug.ilike.%${safeQ}%`
              );
            }
          }
          return q
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to);
        };
        let res = await buildQuery(SHOP_LIST_COLS);
        if (res.error) res = await buildQuery(SHOP_LIST_CORE_COLS);
        if (res.error) {
          logSupabaseError('fetchAdminShopsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل قائمة المحلات'));
        }
        const rows = (res.data || []).map(mapDbShopRow);
        setShops((prev) => {
          const map = new Map(prev.map((s) => [s.id, s]));
          for (const s of rows) map.set(s.id, { ...(map.get(s.id) || {}), ...s });
          return Array.from(map.values());
        });
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchAdminPaymentsPage = useCallback(
    async ({ page, pageSize = 25 }: { page: number; pageSize?: number }): Promise<PaginatedResult<PaymentRecord>> => {
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !isAdminRole(sessionRef.current?.role) || !liveSess?.user) {
        const from = page * pageSize;
        const rows = paymentsRef.current.slice(from, from + pageSize);
        return {
          rows,
          totalCount: page === 0 ? paymentsRef.current.length : null,
          hasMore: from + pageSize < paymentsRef.current.length,
        };
      }
      return cachedQuery(`payments:admin:p=${page}:s=${pageSize}`, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const res = await supabase!
          .from('payments')
          .select(PAYMENT_COLS, page === 0 ? { count: 'exact' } : undefined)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to);
        if (res.error) {
          logSupabaseError('fetchAdminPaymentsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل المدفوعات'));
        }
        const rows = (res.data || []).map(mapDbPaymentRow);
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchAdminAuditLogsPage = useCallback(
    async ({ page, pageSize = 25 }: { page: number; pageSize?: number }): Promise<PaginatedResult<AuditLog>> => {
      const liveSess = supabase ? await ensureReadySupabaseSession() : null;
      if (!supabase || !isAdminRole(sessionRef.current?.role) || !liveSess?.user) {
        const from = page * pageSize;
        const rows = auditRef.current.slice(from, from + pageSize);
        return {
          rows,
          totalCount: page === 0 ? auditRef.current.length : null,
          hasMore: from + pageSize < auditRef.current.length,
        };
      }
      return cachedQuery(`audit:admin:p=${page}:s=${pageSize}`, async () => {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const res = await supabase!
          .from('audit_logs')
          .select(AUDIT_COLS, page === 0 ? { count: 'exact' } : undefined)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to);
        if (res.error) {
          logSupabaseError('fetchAdminAuditLogsPage', res.error);
          throw new Error(formatSupabaseError(res.error, 'تعذر تحميل سجل النشاط'));
        }
        const rows = (res.data || []).map(mapDbAuditRow);
        return {
          rows,
          totalCount: page === 0 ? res.count ?? rows.length : null,
          hasMore: rows.length === pageSize,
        };
      });
    },
    []
  );

  const fetchAdminStatsSummary = useCallback(async (): Promise<AdminStatsSummary> => {
    const liveSess = supabase ? await ensureReadySupabaseSession() : null;
    if (!supabase || !isAdminRole(sessionRef.current?.role) || !liveSess?.user) {
      const s = shopsRef.current;
      return {
        totalShops: s.length,
        pendingShops: s.filter((x) => x.status === 'pending').length,
        activeShops: s.filter((x) => x.status === 'active').length,
        trialShops: s.filter((x) => x.status === 'trial').length,
        pausedOrExpiredShops: s.filter((x) => x.status === 'paused' || x.status === 'expired').length,
        totalProducts: productsRef.current.filter((p) => !p.isDeleted).length,
        totalInquiries: inqRef.current.length,
        totalCrmCustomers: crmRef.current.length,
        paidRevenue: paymentsRef.current.filter((p) => p.status === 'ok').reduce((sum, p) => sum + p.amount, 0),
      };
    }

    return cachedQuery('admin-stats:summary', async () => {
      try {
        const [
          totalRes,
          pendingRes,
          activeRes,
          trialRes,
          pausedRes,
          prodsRes,
          inqRes,
          crmRes,
          paidRes,
        ] = await Promise.all([
          supabase!.from('shops').select('id', { count: 'exact', head: true }),
          supabase!.from('shops').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
          supabase!.from('shops').select('id', { count: 'exact', head: true }).eq('status', 'active'),
          supabase!.from('shops').select('id', { count: 'exact', head: true }).eq('status', 'trial'),
          supabase!.from('shops').select('id', { count: 'exact', head: true }).in('status', ['paused', 'expired']),
          supabase!.from('products').select('id', { count: 'exact', head: true }).eq('is_deleted', false),
          supabase!.from('inquiries').select('id', { count: 'exact', head: true }),
          supabase!.from('crm_customers').select('id', { count: 'exact', head: true }),
          supabase!.from('payments').select('amount').eq('status', 'ok'),
        ]);
        const paidRevenue = (paidRes.data || []).reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
        return {
          totalShops: totalRes.count ?? shopsRef.current.length,
          pendingShops: pendingRes.count ?? 0,
          activeShops: activeRes.count ?? 0,
          trialShops: trialRes.count ?? 0,
          pausedOrExpiredShops: pausedRes.count ?? 0,
          totalProducts: prodsRes.count ?? 0,
          totalInquiries: inqRes.count ?? 0,
          totalCrmCustomers: crmRes.count ?? 0,
          paidRevenue,
        };
      } catch (err: any) {
        logSupabaseError('fetchAdminStatsSummary', err);
        const s = shopsRef.current;
        return {
          totalShops: s.length,
          pendingShops: s.filter((x) => x.status === 'pending').length,
          activeShops: s.filter((x) => x.status === 'active').length,
          trialShops: s.filter((x) => x.status === 'trial').length,
          pausedOrExpiredShops: s.filter((x) => x.status === 'paused' || x.status === 'expired').length,
          totalProducts: productsRef.current.filter((p) => !p.isDeleted).length,
          totalInquiries: inqRef.current.length,
          totalCrmCustomers: crmRef.current.length,
          paidRevenue: 0,
        };
      }
    });
  }, []);

  const loadShopAdminContext = useCallback(
    async (shopId: string) => {
      if (!supabase || !shopId || !sessionRef.current?.userId) return;
      const liveSess = await ensureReadySupabaseSession();
      if (!liveSess?.user) return;
      const [shopRes, prodsRes, inqRes, crmRes] = await Promise.all([
        cachedQuery(`shops:detail:${shopId}`, async () => {
          const r = await supabase!.from('shops').select(SHOP_DETAIL_COLS).eq('id', shopId).maybeSingle();
          if (r.error) logSupabaseError('loadShopAdminContext:shops', r.error);
          if (r.error && isAuthOrRlsError(r.error)) return r;
          return r.error ? supabase!.from('shops').select(SHOP_LIST_CORE_COLS).eq('id', shopId).maybeSingle() : r;
        }),
        fetchMerchantProductsPage({ shopId, page: 0, pageSize: 24 }),
        fetchMerchantInquiriesPage({ shopId, page: 0, pageSize: 25 }),
        fetchMerchantCrmPage({ shopId, page: 0, pageSize: 25 }),
      ]);
      await fetchScopedCatalog(shopId);
      if (shopRes.data) {
        const mapped = mapDbShopRow(shopRes.data);
        setShops((prev) => [mapped, ...prev.filter((s) => s.id !== mapped.id)]);
      }
      if (prodsRes.rows.length) mergeProductsState(prodsRes.rows);
      setInq((prev) => [...inqRes.rows, ...prev.filter((x) => x.shopId !== shopId)]);
      setCrmCustomers((prev) => [...crmRes.rows, ...prev.filter((x) => x.shopId !== shopId)]);
    },
    [fetchMerchantCrmPage, fetchMerchantInquiriesPage, fetchMerchantProductsPage, fetchScopedCatalog, mergeProductsState]
  );

  const hydrateInflightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);

  // Route-scoped & Role-scoped Hydration (no global table dumps, zero select('*'))
  const hydrateFromSupabase = useCallback(
    async (opts?: { role?: AuthSession['role']; shopId?: string; routeOverride?: string; force?: boolean }) => {
      if (!supabase) return;
      const curPath =
        opts?.routeOverride ||
        (typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/');
      const activeRole = opts?.role ?? sessionRef.current?.role;
      const activeShopId = opts?.shopId ?? adminPreviewShopIdRef.current ?? sessionRef.current?.shopId;
      const force = Boolean(opts?.force);
      const inflightKey = `${curPath}|${activeRole || 'anon'}|${activeShopId || ''}`;

      if (!force && hydrateInflightRef.current?.key === inflightKey) {
        return hydrateInflightRef.current.promise;
      }

      const promise = (async () => {
        try {
          const pathOnly = curPath.split('?')[0];
        const queryString = curPath.includes('?') ? curPath.split('?')[1] : '';
        const queryShopSlug = new URLSearchParams(queryString).get('shop');
        const isAdminPath = pathOnly.startsWith('/admin');
        const isMerchantPath = pathOnly.startsWith('/merchant');
        const isDirectoryPath = pathOnly.startsWith('/stores') || pathOnly.startsWith('/directory');
        const isLegalPath =
          pathOnly === '/privacy' ||
          pathOnly === '/privacy/' ||
          pathOnly === '/terms' ||
          pathOnly === '/terms/';
        const isLandingPath = (pathOnly === '/' || pathOnly === '') && !queryShopSlug;
        const isStorefrontPath =
          !isLandingPath && !isAdminPath && !isMerchantPath && !isDirectoryPath && !isLegalPath;

        const storefrontSlug = pathOnly.startsWith('/s/')
          ? decodeURIComponent(pathOnly.slice(3).replace(/^\/+|\/+$/g, '').split('/')[0])
          : pathOnly.startsWith('/shop/')
          ? decodeURIComponent(pathOnly.slice(6).replace(/^\/+|\/+$/g, '').split('/')[0])
          : queryShopSlug
          ? decodeURIComponent(queryShopSlug)
          : isStorefrontPath
          ? decodeURIComponent(pathOnly.slice(1).split('/')[0])
          : '';

        const activeRole = opts?.role ?? sessionRef.current?.role;
        const activeShopId = opts?.shopId ?? adminPreviewShopIdRef.current ?? sessionRef.current?.shopId;
        const force = Boolean(opts?.force);

        // 1. Public / Customer Storefront: fetch ONLY that shop, its catalog, and page 0 (24) of published products
        if (isStorefrontPath && storefrontSlug) {
          const [mappedShop] = await Promise.all([
            fetchPublicShopBySlug(storefrontSlug, force).catch(() => null),
            fetchSettingsAndPlans(force),
          ]);
          if (mappedShop) {
            if (force) invalidateCache(`products:storefront:${mappedShop.id}`);
            await Promise.all([
              fetchScopedCatalog(mappedShop.id, force),
              fetchStorefrontProductsPage({ shopId: mappedShop.id, page: 0, pageSize: 24 }),
            ]);
          }
          return;
        }

        // 2. Stores Directory: platform_settings + page 0 (25) of shops_public
        if (isDirectoryPath) {
          if (force) invalidateCache('shops:directory:');
          const [, dirRes] = await Promise.all([
            fetchSettingsAndPlans(force),
            fetchDirectoryShopsPage({ page: 0, pageSize: 25 }),
          ]);
          if (dirRes.rows.length) {
            setShops(dirRes.rows);
          }
          return;
        }

        // 3. Landing Page /: ONLY platform_settings + plans
        if (isLandingPath) {
          await fetchSettingsAndPlans(force);
          return;
        }

        // 4. Admin Dashboard: settings + plans + page 0 shops + payments + audit_logs + cached demo store
        if (isAdminRole(activeRole) && !isMerchantPath && sessionRef.current?.userId) {
          const liveSess = await ensureReadySupabaseSession();
          if (!liveSess?.user) {
            await fetchSettingsAndPlans(force);
            return;
          }
          if (force) {
            invalidateCache('shops:admin:');
            invalidateCache('payments:admin:');
            invalidateCache('audit:admin:');
            invalidateCache('shops:demo_admin');
          }
          const [, shopsRes, payRes, auditRes, demoRes] = await Promise.all([
            fetchSettingsAndPlans(force),
            fetchAdminShopsPage({ page: 0, pageSize: 25 }),
            fetchAdminPaymentsPage({ page: 0, pageSize: 25 }),
            fetchAdminAuditLogsPage({ page: 0, pageSize: 25 }),
            cachedQuery('shops:demo_admin', async () => {
              const r = await supabase!
                .from('shops')
                .select(SHOP_DETAIL_COLS)
                .eq('is_demo_admin_store', true)
                .maybeSingle();
              if (r.error) logSupabaseError('hydrate:demoShop', r.error);
              return r;
            }),
          ]);
          const mergedShops = [...shopsRes.rows];
          if (demoRes?.data) {
            const mappedDemo = mapDbShopRow(demoRes.data);
            setDemoShop(mappedDemo);
            const idx = mergedShops.findIndex((s) => s.id === mappedDemo.id);
            if (idx >= 0) mergedShops[idx] = { ...mergedShops[idx], ...mappedDemo };
            else mergedShops.unshift(mappedDemo);
          }
          if (mergedShops.length) setShops(mergedShops);
          if (payRes.rows.length) setPayments(payRes.rows);
          if (auditRes.rows.length) setAuditLogs(auditRes.rows);
          return;
        }

        // 5. Merchant Dashboard (or Admin previewing a specific shop): ONLY activeShopId
        if (
          activeShopId &&
          sessionRef.current?.userId &&
          (activeRole === 'merchant' || (isAdminRole(activeRole) && isMerchantPath))
        ) {
          const liveSess = await ensureReadySupabaseSession();
          if (!liveSess?.user) {
            await fetchSettingsAndPlans(force);
            return;
          }
          if (force) {
            invalidateCache(`shops:detail:${activeShopId}`);
            invalidateCache(`products:merchant:${activeShopId}`);
            invalidateCache(`inquiries:merchant:${activeShopId}`);
            invalidateCache(`crm:merchant:${activeShopId}`);
          }
          const [shopRes, , prodsRes, inqRes, crmRes] = await Promise.all([
            cachedQuery(`shops:detail:${activeShopId}`, async () => {
              const r = await supabase!.from('shops').select(SHOP_DETAIL_COLS).eq('id', activeShopId).maybeSingle();
              if (r.error) logSupabaseError('hydrate:merchantShop', r.error);
              if (r.error && isAuthOrRlsError(r.error)) return r;
              return r.error
                ? supabase!.from('shops').select(SHOP_LIST_CORE_COLS).eq('id', activeShopId).maybeSingle()
                : r;
            }),
            fetchSettingsAndPlans(force),
            fetchMerchantProductsPage({ shopId: activeShopId, page: 0, pageSize: 24 }),
            fetchMerchantInquiriesPage({ shopId: activeShopId, page: 0, pageSize: 25 }),
            fetchMerchantCrmPage({ shopId: activeShopId, page: 0, pageSize: 25 }),
            fetchScopedCatalog(activeShopId, force),
          ]);
          if (shopRes.data) {
            const mappedOwn = mapDbShopRow(shopRes.data);
            setShops((prev) => [mappedOwn, ...prev.filter((s) => s.id !== mappedOwn.id)]);
            if (mappedOwn.slug) setActiveShopSlug(mappedOwn.slug);
          }
          if (prodsRes.rows.length) mergeProductsState(prodsRes.rows);
          setInq(inqRes.rows);
          setCrmCustomers(crmRes.rows);
          return;
        }

        // 6. Unauthenticated login page (/merchant or /admin before sign-in)
        await fetchSettingsAndPlans(force);
      } catch (err) {
        if (!isAbortError(err)) {
          // Keep graceful local state if schema isn't pushed yet
        }
      } finally {
        if (hydrateInflightRef.current?.key === inflightKey) {
          hydrateInflightRef.current = null;
        }
      }
      })();

      hydrateInflightRef.current = { key: inflightKey, promise };
      return promise;
    },
    [
      fetchAdminAuditLogsPage,
      fetchAdminPaymentsPage,
      fetchAdminShopsPage,
      fetchDirectoryShopsPage,
      fetchMerchantCrmPage,
      fetchMerchantInquiriesPage,
      fetchMerchantProductsPage,
      fetchPublicShopBySlug,
      fetchScopedCatalog,
      fetchSettingsAndPlans,
      fetchStorefrontProductsPage,
      mergeProductsState,
    ]
  );

  const resolveInflightRef = useRef<{ userId: string; promise: Promise<{ role: 'super_admin' | 'admin' | 'merchant'; needsMfa: boolean } | null> } | null>(null);

  const resolveSupabaseUser = useCallback(
    async (user: { id: string; email?: string | null; user_metadata?: any }, shouldRedirect: boolean) => {
      if (!supabase) return null;
      if (resolveInflightRef.current?.userId === user.id) {
        return resolveInflightRef.current.promise;
      }

      const promise = (async () => {
        const readySess = await ensureReadySupabaseSession();
        if (!readySess?.user || readySess.user.id !== user.id) {
          return null;
        }

        const email = (user.email || '').trim().toLowerCase();
        const adminEmail = getAdminOwnerEmail();

        let roleRow: { role: 'super_admin' | 'admin' | 'merchant'; shop_id?: string | null } | null = null;

        const { data: byId, error: byIdErr } = await supabase!
          .from('user_roles')
          .select('role, shop_id')
          .eq('user_id', user.id)
          .maybeSingle();

        if (byIdErr) {
          logSupabaseError('resolveSupabaseUser:user_roles_by_id', byIdErr);
        }

        if (byId) {
          roleRow = byId;
        } else if (!byIdErr && email) {
          const { data: byEmail, error: byEmailErr } = await supabase!
            .from('user_roles')
            .select('role, shop_id')
            .eq('email', email)
            .maybeSingle();
          if (byEmailErr) {
            logSupabaseError('resolveSupabaseUser:user_roles_by_email', byEmailErr);
          } else if (byEmail) {
            roleRow = byEmail;
          }
        }

        const isAdmin =
          roleRow?.role === 'super_admin' ||
          roleRow?.role === 'admin' ||
          (adminEmail && email === adminEmail);

        if (isAdmin) {
          const { data: factors } = await supabase!.auth.mfa.listFactors();
          const verifiedTotp = factors?.totp?.find((f) => f.status === 'verified');
          const nextSess: AuthSession = {
            userId: user.id,
            email: user.email || adminEmail,
            role: 'super_admin',
            mfaVerified: !verifiedTotp,
          };
          sessionRef.current = nextSess;
          setSession(nextSess);
          const curPath = typeof window !== 'undefined' ? window.location.pathname : '';
          const isIntentionalPreviewOrNav = curPath.startsWith('/s/') || curPath.startsWith('/shop/');
          if (shouldRedirect && !isIntentionalPreviewOrNav && !curPath.startsWith('/admin')) {
            navigate('/admin');
          } else {
            await hydrateFromSupabase({ role: 'super_admin' });
          }
          return { role: 'super_admin' as const, needsMfa: Boolean(verifiedTotp) };
        }

        // Regular merchant account — query ONLY own shop (skip if user_roles failed due to auth/RLS)
        let shopId = roleRow?.shop_id || undefined;
        let ownShopRow: any = null;
        if (!isAuthOrRlsError(byIdErr)) {
          if (shopId) {
            const r = await supabase!.from('shops').select(SHOP_DETAIL_COLS).eq('id', shopId).maybeSingle();
            if (r.error && !isAuthOrRlsError(r.error)) {
              ownShopRow = (await supabase!.from('shops').select(SHOP_LIST_CORE_COLS).eq('id', shopId).maybeSingle()).data || null;
            } else {
              ownShopRow = r.data || null;
            }
          }
          if (!ownShopRow) {
            const r = await supabase!.from('shops').select(SHOP_DETAIL_COLS).eq('owner_id', user.id).maybeSingle();
            const existingShop =
              r.error && !isAuthOrRlsError(r.error)
                ? (await supabase!.from('shops').select(SHOP_LIST_CORE_COLS).eq('owner_id', user.id).maybeSingle()).data
                : r.data;
            if (existingShop) {
              ownShopRow = existingShop;
              shopId = existingShop.id;
            }
          }
        }

        if (ownShopRow) {
          const mappedOwn = mapDbShopRow(ownShopRow);
          setShops((prev) => [mappedOwn, ...prev.filter((s) => s.id !== mappedOwn.id)]);
          if (mappedOwn.slug) setActiveShopSlug(mappedOwn.slug);
        }

        const nextMerchantSess: AuthSession = {
          userId: user.id,
          email: user.email || '',
          role: 'merchant',
          shopId,
        };
        sessionRef.current = nextMerchantSess;
        setSession(nextMerchantSess);
        await hydrateFromSupabase({ role: 'merchant', shopId });
        if (ownShopRow) {
          const mappedOwn = mapDbShopRow(ownShopRow);
          setShops((prev) => (prev.some((s) => s.id === mappedOwn.id) ? prev : [mappedOwn, ...prev]));
        }
        if (shouldRedirect && !window.location.pathname.startsWith('/merchant')) {
          navigate('/merchant');
        }
        return { role: 'merchant' as const, needsMfa: false };
      })();

      resolveInflightRef.current = { userId: user.id, promise };
      try {
        return await promise;
      } finally {
        if (resolveInflightRef.current?.userId === user.id) {
          resolveInflightRef.current = null;
        }
      }
    },
    [hydrateFromSupabase, navigate]
  );

  const refreshUserSessionAndShop = useCallback(async (): Promise<Shop | null> => {
    if (!supabase) return null;
    const readySess = await ensureReadySupabaseSession();
    if (!readySess?.user) return null;
    const user = readySess.user;
    const email = (user.email || '').trim().toLowerCase();
    const adminEmail = getAdminOwnerEmail();

    const { data: roleRow, error: roleErr } = await supabase
      .from('user_roles')
      .select('role, shop_id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (roleErr) logSupabaseError('refreshUserSessionAndShop:user_roles', roleErr);

    const isAdmin =
      roleRow?.role === 'super_admin' ||
      roleRow?.role === 'admin' ||
      (adminEmail && email === adminEmail);

    if (isAdmin) {
      const nextSess: AuthSession = {
        userId: user.id,
        email: user.email || adminEmail,
        role: 'super_admin',
      };
      sessionRef.current = nextSess;
      setSession(nextSess);
      await hydrateFromSupabase({ role: 'super_admin', force: true });
      return null;
    }

    let shopId = roleRow?.shop_id || undefined;
    let shopRow: any = null;
    if (!isAuthOrRlsError(roleErr)) {
      if (shopId) {
        const r = await supabase.from('shops').select(SHOP_DETAIL_COLS).eq('id', shopId).maybeSingle();
        shopRow =
          (r.error && !isAuthOrRlsError(r.error)
            ? (await supabase.from('shops').select(SHOP_LIST_CORE_COLS).eq('id', shopId).maybeSingle()).data
            : r.data) || null;
      }
      if (!shopRow) {
        const r = await supabase.from('shops').select(SHOP_DETAIL_COLS).eq('owner_id', user.id).maybeSingle();
        const existingShop =
          r.error && !isAuthOrRlsError(r.error)
            ? (await supabase.from('shops').select(SHOP_LIST_CORE_COLS).eq('owner_id', user.id).maybeSingle()).data
            : r.data;
        if (existingShop) {
          shopRow = existingShop;
          shopId = existingShop.id;
        }
      }
    }

    let mapped: Shop | null = null;
    if (shopRow) {
      mapped = mapDbShopRow(shopRow);
      setShops((prev) => [mapped!, ...prev.filter((s) => s.id !== mapped!.id)]);
      if (mapped.slug) setActiveShopSlug(mapped.slug);
    }

    const nextSess: AuthSession = {
      userId: user.id,
      email: user.email || '',
      role: 'merchant',
      shopId,
    };
    sessionRef.current = nextSess;
    setSession(nextSess);
    await hydrateFromSupabase({ role: 'merchant', shopId, force: true });
    if (mapped) {
      setShops((prev) => [mapped!, ...prev.filter((s) => s.id !== mapped!.id)]);
    }
    return mapped;
  }, [hydrateFromSupabase]);

  // Auth initialization (wait for ready session before any protected query)
  useEffect(() => {
    if (!supabase) {
      setAuthLoading(false);
      return;
    }

    let mounted = true;
    let initialSyncCompleted = false;

    const syncAuth = async () => {
      try {
        const readySess = await ensureReadySupabaseSession();
        if (readySess?.user && mounted) {
          const curPath = window.location.pathname;
          const onAuthLanding = curPath === '/merchant' || curPath === '/admin';
          await resolveSupabaseUser(readySess.user, onAuthLanding);
        } else if (mounted) {
          await hydrateFromSupabase();
        }
      } finally {
        initialSyncCompleted = true;
        if (mounted) setAuthLoading(false);
      }
    };

    void syncAuth();

    const { data: authSub } = supabase.auth.onAuthStateChange(async (event, sbSess) => {
      if (!mounted) return;
      if (event === 'INITIAL_SESSION') return;
      if (event === 'SIGNED_IN' && sbSess?.user && sbSess?.access_token) {
        if (!initialSyncCompleted) return;
        await resolveSupabaseUser(sbSess.user, true);
      } else if (event === 'SIGNED_OUT') {
        sessionRef.current = null;
        setSession(null);
        setAdminPreviewShopId(null);
        setDemoShop(null);
        clearAllQueryCache();
      }
    });

    return () => {
      mounted = false;
      authSub.subscription.unsubscribe();
    };
  }, [hydrateFromSupabase, resolveSupabaseUser]);

  // Hydrate cleanly when navigating between routes (uses 60s queryCache so cached routes are instant)
  useEffect(() => {
    if (!supabase || authLoading) return;
    hydrateFromSupabase({ routeOverride: route });
  }, [route, authLoading, hydrateFromSupabase]);

  // Scoped Realtime: ONLY when logged in as merchant with an active shopId
  useEffect(() => {
    if (!supabase || session?.role !== 'merchant' || !session.shopId) return;
    const shopId = session.shopId;
    const channel = supabase
      .channel(`merchant-shop-${shopId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'products', filter: `shop_id=eq.${shopId}` },
        () => {
          invalidateCache(`products:merchant:${shopId}`);
          hydrateFromSupabase({ role: 'merchant', shopId, force: true });
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'inquiries', filter: `shop_id=eq.${shopId}` },
        () => {
          invalidateCache(`inquiries:merchant:${shopId}`);
          hydrateFromSupabase({ role: 'merchant', shopId, force: true });
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'lens_types', filter: `shop_id=eq.${shopId}` },
        () => {
          invalidateCache(`catalog:${shopId}`);
          fetchScopedCatalog(shopId, true);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'brands', filter: `shop_id=eq.${shopId}` },
        () => {
          invalidateCache(`catalog:${shopId}`);
          fetchScopedCatalog(shopId, true);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'extras', filter: `shop_id=eq.${shopId}` },
        () => {
          invalidateCache(`catalog:${shopId}`);
          fetchScopedCatalog(shopId, true);
        }
      )
      .subscribe();

    return () => {
      supabase?.removeChannel(channel);
    };
  }, [session?.role, session?.shopId, fetchScopedCatalog, hydrateFromSupabase]);

  const logAudit = useCallback(
    async (action: string, details: string, shopId?: string) => {
      const actorRole: 'admin' | 'merchant' = isAdminRole(session?.role) ? 'admin' : 'merchant';
      const safeAction = String(action || '').trim() || 'نشاط في المنصة';
      const safeDetails = String(details || '').trim() || safeAction;
      const entry: AuditLog = {
        id: 'aud-' + Date.now(),
        actorRole,
        shopId,
        action: safeAction,
        details: safeDetails,
        createdAt: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }),
      };
      setAuditLogs((a) => [entry, ...a].slice(0, 100));
      if (supabase && session?.userId) {
        const liveSess = await ensureReadySupabaseSession();
        if (!liveSess?.user) return;
        const { error: auditErr } = await supabase.from('audit_logs').insert({
          actor_id: liveSess.user.id,
          actor_role: actorRole,
          shop_id: shopId || session.shopId || null,
          action: safeAction,
          details: safeDetails,
        });
        if (auditErr) logSupabaseError('logAudit', auditErr);
        invalidateCache('audit:');
      }
    },
    [session]
  );

  const signInUnified = useCallback(
    async (email: string, password: string) => {
      const cleanEmail = email.trim().toLowerCase();
      const adminEmail = getAdminOwnerEmail();

      if (!supabase) {
        if (cleanEmail && (cleanEmail === adminEmail || cleanEmail === 'admin@optiverse.com' || cleanEmail === 'admin@optiverse.app')) {
          setSession({
            userId: 'local-super-admin',
            email: cleanEmail,
            role: 'super_admin',
            mfaVerified: true,
          });
          navigate('/admin');
          return { ok: true, role: 'super_admin' as const, needsMfa: false };
        }
        const matchedShop =
          shops.find((s) => s.ownerEmail?.toLowerCase() === cleanEmail) || activeShop || shops[0];
        setActiveShopSlug(matchedShop.slug);
        setSession({
          userId: 'local-merchant',
          email: cleanEmail || matchedShop.ownerEmail || 'optivibe@optiverse.app',
          role: 'merchant',
          shopId: matchedShop.id,
        });
        navigate('/merchant');
        return { ok: true, role: 'merchant' as const, needsMfa: false };
      }

      const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error || !data.user) {
        logSupabaseError('signInUnified', error);
        return { ok: false, error: formatSupabaseError(error, 'بيانات الدخول غير صحيحة') };
      }
      const res = await resolveSupabaseUser(data.user, true);
      if (!res) {
        return { ok: false, error: 'تعذّر التحقق من صلاحيات الحساب.' };
      }
      return { ok: true, role: res.role, needsMfa: res.needsMfa };
    },
    [activeShop, navigate, resolveSupabaseUser, shops]
  );

  const signInWithSupabase = useCallback(
    async (email: string, password: string, _expectedRole?: 'super_admin' | 'admin' | 'merchant') => {
      return signInUnified(email, password);
    },
    [signInUnified]
  );

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token || null;
  }, []);

  const signInWithGoogle = useCallback(async () => {
    if (!supabase) {
      // Local preview fallback for Google Sign-In so flows are immediately testable without remote secrets
      const newShopId = 'shop-' + Date.now();
      const trialEndsAt = new Date(Date.now() + 14 * 86400000).toISOString();
      const slug = makeSlug('google-optics');
      const newShop: Shop = {
        id: newShopId,
        name: 'متجر Google التجريبي',
        ownerName: 'تاجر Google',
        ownerEmail: 'merchant.google@gmail.com',
        city: 'القاهرة',
        slug,
        plan: 'أساسية',
        days: 14,
        trialEndsAt,
        status: 'trial',
        exp: 'تجربة 14 يوماً',
        price: 600,
        color: '#0284C7',
        wa: '01001234567',
        logo: '👓',
      };
      setShops((a) => [newShop, ...a]);
      await seedCatalogForShop(newShopId, false);
      setExtraShops((x) => x + 1);
      setActiveShopSlug(slug);
      setSession({
        userId: 'google-preview-' + Date.now(),
        email: 'merchant.google@gmail.com',
        role: 'merchant',
        shopId: newShopId,
      });
      navigate('/merchant');
      toast('تم تسجيل الدخول بحساب Google وتفعيل 14 يوماً تجريبية مجاناً ✓');
      return { ok: true };
    }

    const redirectTo = `${window.location.origin}/merchant`;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo },
    });
    if (error) {
      logSupabaseError('signInWithGoogle', error);
      return { ok: false, error: formatSupabaseError(error, 'تعذر تسجيل الدخول بحساب Google') };
    }
    return { ok: true };
  }, [navigate, seedCatalogForShop, toast]);

  const registerMerchant = useCallback(
    async ({
      email,
      password,
      ownerName,
      shopName,
      wa,
      city,
    }: {
      email: string;
      password: string;
      ownerName?: string;
      shopName: string;
      wa: string;
      city: string;
    }) => {
      const pwCheck = checkPasswordStrength(password);
      if (!pwCheck.valid) {
        return { ok: false, error: pwCheck.errorMessage || PASSWORD_STRENGTH_ERROR_AR };
      }

      const finalSlug = makeSlug(shopName);
      const trialEndsAt = new Date(Date.now() + 14 * 86400000).toISOString();
      const cleanOwner = ownerName?.trim() || email.split('@')[0] || 'تاجر جديد';

      if (!supabase) {
        const newShopId = 'shop-' + Date.now();
        const newShop: Shop = {
          id: newShopId,
          name: shopName,
          ownerName: cleanOwner,
          ownerEmail: email,
          city: city || 'القاهرة',
          slug: finalSlug,
          plan: 'الأساسية',
          planTier: 'basic',
          days: 14,
          trialEndsAt,
          status: 'trial',
          exp: 'تجربة 14 يوماً',
          price: 599,
          aiCreditsLimit: 25,
          color: '#0284C7',
          wa: wa || '01001234567',
          logo: '👓',
        };
        setShops((a) => [newShop, ...a]);
        await seedCatalogForShop(newShopId, false);
        setExtraShops((x) => x + 1);
        setActiveShopSlug(finalSlug);
        setSession({ userId: 'merchant-' + Date.now(), email, role: 'merchant', shopId: newShopId });
        await logAudit('تسجيل تاجر جديد (تجربة 14 يوماً)', `${shopName} — ${cleanOwner}`, newShopId);
        navigate('/merchant');
        return { ok: true };
      }

      if (!shopName.trim() || shopName.trim().length < 2 || shopName.trim().length > 80) {
        return { ok: false, error: 'اسم المحل يجب أن يكون بين 2 و80 حرفاً' };
      }
      const cleanWa = (wa?.trim() || '')
        .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
        .replace(/\D/g, '');
      if (!/^\d{10,15}$/.test(cleanWa)) {
        return { ok: false, error: 'رقم الهاتف غير صحيح (يجب أن يكون بين 10 و15 رقماً)' };
      }
      if (!city || !city.trim()) {
        return { ok: false, error: 'يرجى تحديد المحافظة / المدينة' };
      }

      const { data: authData, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            full_name: cleanOwner,
            shop_name: shopName.trim(),
            phone: cleanWa,
            governorate: city.trim(),
          },
        },
      });
      if (error || !authData.user) {
        logSupabaseError('registerMerchant', error);
        return { ok: false, error: formatSupabaseError(error, 'تعذّر إنشاء الحساب') };
      }

      return {
        ok: true,
        error: 'تم تسجيل الحساب بنجاح. يرجى تأكيد بريدك الإلكتروني (إذا لزم) وتسجيل الدخول.',
      };
    },
    [hydrateFromSupabase, logAudit, navigate, seedCatalogForShop]
  );

  const signOut = useCallback(async () => {
    if (supabase) await supabase.auth.signOut();
    sessionRef.current = null;
    setSession(null);
    setAdminPreviewShopId(null);
    setDemoShop(null);
    clearAllQueryCache();
    navigate('/');
    toast('تم تسجيل الخروج ✓');
  }, [navigate, toast]);

  const uploadAssetToStorage = useCallback(
    async (blob: Blob, folder: string, ext: string): Promise<string> => {
      const optimized = await optimizeImageForUpload(blob, { extHint: ext, maxWidth: 1600, quality: 0.8 });
      const finalBlob = optimized.blob;
      const finalExt = optimized.ext || ext;
      if (supabase && sessionRef.current?.userId) {
        const cleanFolder = folder.replace(/^\/+|\/+$/g, '');
        const path = `${cleanFolder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${finalExt}`;
        const { error } = await supabase.storage.from('optiverse-assets').upload(path, finalBlob, {
          cacheControl: '3600',
          upsert: false,
          contentType: optimized.contentType || (finalExt === 'glb' ? 'model/gltf-binary' : `image/${finalExt}`),
        });
        if (!error) {
          const { data } = supabase.storage.from('optiverse-assets').getPublicUrl(path);
          return data.publicUrl;
        }
        logSupabaseError('uploadAssetToStorage', error);
      }
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(finalBlob);
      });
    },
    []
  );

  const uploadRxPrescriptionToStorage = useCallback(
    async (shopId: string, blob: Blob, ext: string): Promise<string> => {
      const optimized = await optimizeImageForUpload(blob, { extHint: ext, maxWidth: 1600, quality: 0.8 });
      const finalBlob = optimized.blob;
      const cleanExt = (optimized.ext || ext).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webp';
      if (supabase) {
        const fileId = generateId('rx');
        const path = `${shopId}/${fileId}.${cleanExt}`;
        const contentType =
          optimized.contentType ||
          (cleanExt === 'pdf' ? 'application/pdf' : cleanExt === 'webp' ? 'image/webp' : `image/${cleanExt}`);
        const { error } = await supabase.storage.from('optiverse-rx').upload(path, finalBlob, {
          cacheControl: '3600',
          upsert: false,
          contentType,
        });
        if (error) {
          logSupabaseError('uploadRxPrescriptionToStorage', error);
          throw new Error(formatSupabaseError(error, 'تعذر رفع ملف الكشف الطبي'));
        }
        return `optiverse-rx://${path}`;
      }
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(finalBlob);
      });
    },
    []
  );

  const updateShop = useCallback(
    async (shopId: string, patch: Partial<Shop>): Promise<boolean> => {
      if (
        patch.promoBannerEnabled !== undefined ||
        patch.promoBannerText !== undefined ||
        patch.reminderNotificationsEnabled !== undefined
      ) {
        writeShopPrefsPatch(shopId, {
          ...(patch.promoBannerEnabled !== undefined ? { promoBannerEnabled: patch.promoBannerEnabled } : {}),
          ...(patch.promoBannerText !== undefined ? { promoBannerText: patch.promoBannerText } : {}),
          ...(patch.reminderNotificationsEnabled !== undefined
            ? { reminderNotificationsEnabled: patch.reminderNotificationsEnabled }
            : {}),
        });
      }
      setShops((a) => a.map((s) => (s.id === shopId ? { ...s, ...patch } : s)));
      setDemoShop((prev) => (prev && prev.id === shopId ? { ...prev, ...patch } : prev));
      invalidateCache('shops:');
      invalidateCache('admin-stats:');
      if (supabase && sessionRef.current?.userId) {
        const adminActing = isAdminRole(sessionRef.current?.role);
        const payload: Record<string, any> = {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.ownerName !== undefined ? { owner_name: patch.ownerName } : {}),
          ...(patch.ownerEmail !== undefined ? { owner_email: patch.ownerEmail } : {}),
          ...(patch.city !== undefined ? { city: patch.city } : {}),
          ...(patch.governorate !== undefined ? { governorate: patch.governorate } : {}),
          ...(patch.address !== undefined ? { address: patch.address } : {}),
          ...(patch.mapsUrl !== undefined ? { maps_url: patch.mapsUrl } : {}),
          ...(patch.onboardingCompleted !== undefined
            ? { onboarding_completed: patch.onboardingCompleted }
            : {}),
          ...(patch.enableDeliveryService !== undefined
            ? { enable_delivery_service: patch.enableDeliveryService }
            : {}),
          ...(patch.deliveryFee !== undefined ? { delivery_fee: patch.deliveryFee } : {}),
          ...(patch.deliveryAreas !== undefined ? { delivery_areas: patch.deliveryAreas } : {}),
          ...(patch.recall6mEnabled !== undefined ? { recall_6m_enabled: patch.recall6mEnabled } : {}),
          ...(patch.recall12mEnabled !== undefined ? { recall_12m_enabled: patch.recall12mEnabled } : {}),
          ...(patch.logo !== undefined ? { logo: patch.logo } : {}),
          ...(patch.color !== undefined ? { color: patch.color } : {}),
          ...(patch.wa !== undefined ? { wa_phone: patch.wa } : {}),
          ...(adminActing
            ? {
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                ...(patch.days !== undefined ? { days_left: patch.days } : {}),
                ...(patch.exp !== undefined ? { expires_label: patch.exp } : {}),
                ...(patch.trialEndsAt !== undefined ? { trial_ends_at: patch.trialEndsAt } : {}),
                ...(patch.expiresAt !== undefined ? { expires_at: patch.expiresAt } : {}),
                ...(patch.isFeatured !== undefined ? { is_featured: patch.isFeatured } : {}),
                ...(patch.plan !== undefined ? { plan_name: patch.plan } : {}),
                ...(patch.planTier !== undefined ? { plan_tier: patch.planTier } : {}),
                ...(patch.price !== undefined ? { price: patch.price } : {}),
                ...(patch.billingCycle !== undefined ? { billing_cycle: patch.billingCycle } : {}),
                ...(patch.aiCreditsLimit !== undefined ? { ai_credits_limit: patch.aiCreditsLimit } : {}),
                ...(patch.isDemoAdminStore !== undefined
                  ? { is_demo_admin_store: patch.isDemoAdminStore }
                  : {}),
              }
            : {}),
        };
        if (Object.keys(payload).length > 0) {
          const { error } = await supabase.from('shops').update(payload).eq('id', shopId);
          if (error) {
            logSupabaseError('updateShop:core', error);
            toast(formatSupabaseError(error, 'تعذر تحديث بيانات المتجر'));
            return false;
          }
        }
        if (
          patch.themeKey !== undefined ||
          patch.aiLogoGenerations !== undefined ||
          patch.merchantLensConfigs !== undefined ||
          patch.tagline !== undefined ||
          patch.bannerImageUrl !== undefined ||
          patch.videoUrl !== undefined ||
          patch.groupColorsInStore !== undefined ||
          patch.showColorSwatchesToCustomer !== undefined ||
          patch.showStockCountToCustomer !== undefined ||
          patch.hideOutOfStockToCustomer !== undefined ||
          patch.showBusinessHoursBar !== undefined ||
          patch.workingHoursStart !== undefined ||
          patch.workingHoursEnd !== undefined ||
          patch.reminderReviewHours !== undefined ||
          patch.reminderMaintenanceMonths !== undefined ||
          patch.reminderExamMonths !== undefined ||
          patch.reminderMode !== undefined ||
          patch.reminderNotificationsEnabled !== undefined ||
          patch.promoBannerEnabled !== undefined ||
          patch.promoBannerText !== undefined
        ) {
          try {
            const { error: extErr } = await supabase
              .from('shops')
              .update({
                ...(patch.themeKey !== undefined ? { theme_key: patch.themeKey } : {}),
                ...(patch.tagline !== undefined ? { tagline: patch.tagline } : {}),
                ...(patch.bannerImageUrl !== undefined ? { banner_image_url: patch.bannerImageUrl } : {}),
                ...(patch.videoUrl !== undefined ? { video_url: patch.videoUrl } : {}),
                ...(patch.aiLogoGenerations !== undefined
                  ? { ai_logo_generations: patch.aiLogoGenerations }
                  : {}),
                ...(patch.merchantLensConfigs !== undefined
                  ? { merchant_lens_configs: patch.merchantLensConfigs }
                  : {}),
                ...(patch.groupColorsInStore !== undefined
                  ? { group_colors_in_store: patch.groupColorsInStore }
                  : {}),
                ...(patch.showColorSwatchesToCustomer !== undefined
                  ? { show_color_swatches_to_customer: patch.showColorSwatchesToCustomer }
                  : {}),
                ...(patch.showStockCountToCustomer !== undefined
                  ? { show_stock_count_to_customer: patch.showStockCountToCustomer }
                  : {}),
                ...(patch.hideOutOfStockToCustomer !== undefined
                  ? { hide_out_of_stock_to_customer: patch.hideOutOfStockToCustomer }
                  : {}),
                ...(patch.showBusinessHoursBar !== undefined
                  ? { show_business_hours_bar: patch.showBusinessHoursBar }
                  : {}),
                ...(patch.workingHoursStart !== undefined ? { working_hours_start: patch.workingHoursStart } : {}),
                ...(patch.workingHoursEnd !== undefined ? { working_hours_end: patch.workingHoursEnd } : {}),
                ...(patch.reminderReviewHours !== undefined
                  ? { reminder_review_hours: patch.reminderReviewHours }
                  : {}),
                ...(patch.reminderMaintenanceMonths !== undefined
                  ? { reminder_maintenance_months: patch.reminderMaintenanceMonths }
                  : {}),
                ...(patch.reminderExamMonths !== undefined
                  ? { reminder_exam_months: patch.reminderExamMonths }
                  : {}),
                ...(patch.reminderMode !== undefined ? { reminder_mode: patch.reminderMode } : {}),
                ...(patch.reminderNotificationsEnabled !== undefined
                  ? { reminder_notifications_enabled: patch.reminderNotificationsEnabled }
                  : {}),
                ...(patch.promoBannerEnabled !== undefined
                  ? { promo_banner_enabled: patch.promoBannerEnabled }
                  : {}),
                ...(patch.promoBannerText !== undefined
                  ? { promo_banner_text: patch.promoBannerText }
                  : {}),
              })
              .eq('id', shopId);
            if (extErr) {
              logSupabaseError('updateShop:extended', extErr);
            }
          } catch (err) {
            logSupabaseError('updateShop:extendedCatch', err);
          }
        }
      }
      return true;
    },
    [toast]
  );

  const saveShopLensConfigs = useCallback(
    async (shopId: string, configs: MerchantLensBrandConfig[]) => {
      await updateShop(shopId, { merchantLensConfigs: configs });
      await logAudit('تحديث أسعار العدسات والشركات', `تحديث مصفوفة عدسات المتجر (${configs.length} شركة)`, shopId);
    },
    [logAudit, updateShop]
  );

  const addTopUpCredits = useCallback(
    async (shopId: string, packFrames = platformSettings.topupPackFrames, packPrice = platformSettings.topupPackPrice) => {
      const target = shops.find((s) => s.id === shopId) || activeShop;
      const adminWa = (import.meta.env.VITE_ADMIN_WA || '').replace(/\D/g, '');
      if (!adminWa) {
        toast('رقم الدعم غير مضبوط');
        return;
      }
      const text = encodeURIComponent(
        `مرحباً إدارة OptiVerse، أرغب في شحن باقة إضافية (+${packFrames} نظارة بـ ${packPrice} ج.م) لمتجر "${target?.name || ''}" (${target?.slug || ''}).`
      );
      const waUrl = `https://wa.me/${adminWa}?text=${text}`;
      if (typeof window !== 'undefined') {
        window.location.href = waUrl;
      }
    },
    [activeShop, platformSettings.topupPackFrames, platformSettings.topupPackPrice, shops, toast]
  );

  const adminTopUpShopAiCredits = useCallback(
    async (shopId: string, credits = 50) => {
      const target = shops.find((s) => s.id === shopId);
      if (!target) return;
      const nextTopup = (target.topupCredits || 0) + credits;
      await updateShop(shopId, { topupCredits: nextTopup });
      await logAudit('شحن رصيد AI للتاجر', `إضافة +${credits} صورة AI لمتجر "${target.name}"`, shopId);
      toast(`تم شحن +${credits} صورة AI لمتجر "${target.name}" بنجاح ✓`);
    },
    [logAudit, shops, toast, updateShop]
  );

  const savePlatformSettings = useCallback(
    async (patch: Partial<PlatformSettings>) => {
      const syncedLensesFlag =
        patch.enableLensesSystem !== undefined
          ? Boolean(patch.enableLensesSystem)
          : patch.enablePrescriptionLenses !== undefined
          ? Boolean(patch.enablePrescriptionLenses)
          : Boolean(platformSettings.enableLensesSystem ?? platformSettings.enablePrescriptionLenses);

      const next: PlatformSettings = {
        ...platformSettings,
        ...patch,
        enablePrescriptionLenses: syncedLensesFlag,
        enableLensesSystem: syncedLensesFlag,
      };
      setPlatformSettings(next);
      if (patch.plans) {
        setPlans(patch.plans);
      }
      invalidateCache('settings:');
      invalidateCache('plans:');
      await logAudit('تحديث إعدادات المنصة', 'تحديث الأسعار والصلاحيات العامة للمنصة');
      if (supabase && sessionRef.current?.userId && isAdminRole(sessionRef.current?.role)) {
        const { error: psErr } = await supabase.from('platform_settings').upsert({
          id: 'default',
          enable_prescription_lenses: syncedLensesFlag,
          allow_merchant_lens_branding_toggle: next.allowMerchantLensBrandingToggle,
          enable_sponsored_suppliers: next.enableSponsoredSuppliers,
          plans: next.plans,
          annual_discount_months: next.annualDiscountMonths,
          trial_days: next.trialDays,
          trial_max_products: next.trialMaxProducts,
          trial_ai_credits: next.trialAiCredits,
          topup_pack_frames: next.topupPackFrames,
          topup_pack_price: next.topupPackPrice,
          sponsored_suppliers: next.sponsoredSuppliers,
          updated_at: new Date().toISOString(),
        });
        if (psErr) {
          logSupabaseError('savePlatformSettings', psErr);
          toast(formatSupabaseError(psErr, 'تعذر حفظ إعدادات المنصة'));
        }
        if (
          patch.enableStoresDirectory !== undefined ||
          patch.landingPreviewFrames !== undefined ||
          patch.enableLensesSystem !== undefined ||
          patch.enablePrescriptionLenses !== undefined ||
          patch.officialLensBrands !== undefined
        ) {
          try {
            const { error: psExtErr } = await supabase
              .from('platform_settings')
              .update({
                enable_stores_directory: Boolean(next.enableStoresDirectory),
                landing_preview_frames: next.landingPreviewFrames || DEFAULT_LANDING_PREVIEW_FRAMES,
                enable_lenses_system: syncedLensesFlag,
                official_lens_brands: next.officialLensBrands || DEFAULT_OFFICIAL_LENS_BRANDS,
              })
              .eq('id', 'default');
            if (psExtErr) logSupabaseError('savePlatformSettings:extended', psExtErr);
          } catch (err) {
            logSupabaseError('savePlatformSettings:extendedCatch', err);
          }
        }
      }
    },
    [logAudit, platformSettings, toast]
  );

  const addShopManual = useCallback(
    async ({
      name,
      ownerName,
      ownerEmail,
      city,
      governorate,
      address,
      mapsUrl,
      plan = 'الأساسية',
      wa = '01001234567',
    }: {
      name: string;
      ownerName?: string;
      ownerEmail?: string;
      city?: string;
      governorate?: string;
      address?: string;
      mapsUrl?: string;
      plan?: string;
      wa?: string;
    }): Promise<Shop> => {
      const matchedPlan = plans.find((pl) => pl.name.includes(plan)) || plans[0];
      const price = matchedPlan?.price ?? 599;
      const slug = makeSlug(name);
      const tempId = generateId('s');
      let finalShop: Shop = {
        id: tempId,
        name: name.trim(),
        ownerName: ownerName?.trim() || 'صاحب المحل',
        ownerEmail: ownerEmail?.trim() || undefined,
        city: city?.trim() || governorate?.trim() || 'القاهرة',
        governorate: governorate?.trim() || city?.trim() || 'القاهرة',
        address: address?.trim() || '',
        mapsUrl: mapsUrl?.trim() || '',
        onboardingCompleted: true,
        enableDeliveryService: false,
        isFeatured: Boolean(matchedPlan?.featuredBoostEnabled),
        aiCreditsLimit: matchedPlan?.monthlyAiCredits ?? 110,
        aiCreditsUsed: 0,
        topupCredits: 0,
        planTier: matchedPlan?.tierKey || 'basic',
        billingCycle: 'monthly',
        plan: matchedPlan?.name || plan,
        days: 30,
        status: 'active',
        exp: 'مفعل (شهر)',
        slug,
        price,
        color: '#0284C7',
        wa,
        logo: '👓',
      };

      if (supabase) {
        const { data: authUserRes, error: authErr } = await supabase.auth.getUser();
        if (authErr || !authUserRes.user || !isAdminRole(sessionRef.current?.role)) {
          if (authErr) logSupabaseError('addShopManual:auth', authErr);
          throw new Error('يجب تسجيل الدخول كأدمن لإنشاء متجر يدوياً');
        }

        const { data: shopRow, error: shopErr } = await supabase
          .from('shops')
          .insert({
            owner_name: finalShop.ownerName,
            owner_email: finalShop.ownerEmail || null,
            name: finalShop.name,
            city: finalShop.city,
            governorate: finalShop.governorate,
            address: finalShop.address,
            maps_url: finalShop.mapsUrl,
            onboarding_completed: true,
            enable_delivery_service: false,
            slug: finalShop.slug,
            wa_phone: finalShop.wa,
            logo: finalShop.logo,
            color: finalShop.color,
          })
          .select('id, slug')
          .single();

        if (shopErr || !shopRow) {
          logSupabaseError('addShopManual:insert', shopErr);
          throw new Error(formatSupabaseError(shopErr, 'تعذّر إنشاء المحل في قاعدة البيانات'));
        }

        if (shopRow?.id) {
          finalShop = { ...finalShop, id: shopRow.id, slug: shopRow.slug || finalShop.slug };
        }
      }

      setShops((a) => [finalShop, ...a]);
      invalidateCache('shops:');
      invalidateCache('admin-stats:');
      await seedCatalogForShop(finalShop.id, Boolean(supabase));
      setExtraShops((x) => x + 1);
      await logAudit('إضافة محل يدوياً', `المحل: ${finalShop.name} (${finalShop.plan})`, finalShop.id);
      return finalShop;
    },
    [logAudit, plans, seedCatalogForShop]
  );

  const savePlan = useCallback(
    async (plan: Plan) => {
      const nextPlans = plans.map((x) => (x.id === plan.id ? plan : x));
      setPlans(nextPlans);
      await savePlatformSettings({ plans: nextPlans });
      if (supabase && sessionRef.current?.userId && isAdminRole(sessionRef.current?.role)) {
        const { error } = await supabase.from('plans').upsert({
          id: plan.id,
          tier_key: plan.tierKey,
          name: plan.name,
          price: plan.price,
          max_products: plan.maxProducts,
          monthly_ai_credits: plan.monthlyAiCredits,
          turbo_upload_enabled: plan.turboUploadEnabled,
          camera_pd_ruler_enabled: plan.cameraPdRulerEnabled,
          featured_boost_enabled: plan.featuredBoostEnabled,
          is_active: plan.on,
          features: plan.feats,
        });
        if (error) {
          logSupabaseError('savePlan', error);
          toast(formatSupabaseError(error, 'تعذر حفظ الباقة'));
        }
      }
    },
    [plans, savePlatformSettings, toast]
  );

  const recordPayment = useCallback(
    async ({
      shopId,
      shopName,
      amount,
      method,
      referenceNo,
      status = 'ok',
    }: {
      shopId?: string;
      shopName: string;
      amount: number;
      method: 'InstaPay' | 'Vodafone Cash';
      referenceNo?: string;
      status?: 'ok' | 'wait' | 'late';
    }) => {
      const invNo = '#INV-' + (400 + Math.floor(Math.random() * 500));
      const rec: PaymentRecord = {
        id: invNo,
        shopId,
        shopName,
        amount,
        method,
        referenceNo: referenceNo?.trim() || undefined,
        status,
        date: new Date().toLocaleDateString('ar-EG'),
      };
      setPayments((a) => [rec, ...a]);
      await logAudit(
        'تسجيل عملية دفع',
        `${shopName} — ${amount} ج.م عبر ${method}${referenceNo ? ` (مرجع: ${referenceNo})` : ''}`,
        shopId
      );
      if (supabase && sessionRef.current?.userId && isAdminRole(sessionRef.current?.role)) {
        const { error } = await supabase.from('payments').insert({
          invoice_no: invNo,
          shop_id: shopId || null,
          shop_name: shopName,
          amount,
          method,
          reference_no: referenceNo?.trim() || null,
          status,
        });
        if (error) {
          logSupabaseError('recordPayment', error);
          toast(formatSupabaseError(error, 'تعذر تسجيل الدفع في قاعدة البيانات'));
        }
        invalidateCache('payments:');
        invalidateCache('admin-stats:');
      }
    },
    [logAudit, toast]
  );

  const addProduct = useCallback(
    async (
      prod: Omit<Product, 'id'>,
      images: ProductImage[] = []
    ): Promise<Product & { mergedStockDuplicate?: boolean }> => {
      // Duplicate Model + Color Auto-Stock Merge
      const normModel = (prod.modelCode || prod.name || '').trim().toLowerCase();
      const normColor = (prod.frameHexColor || prod.frame || '').trim().toLowerCase();
      const duplicateMatch =
        normModel && normColor
          ? productsRef.current.find((existing) => {
              if (existing.shopId !== prod.shopId || existing.isDeleted) return false;
              const existingModel = (existing.modelCode || existing.name || '').trim().toLowerCase();
              const existingCode = (existing.code || '').trim().toLowerCase();
              const existingColor = (existing.frameHexColor || existing.frame || '').trim().toLowerCase();
              const modelMatches =
                existingModel === normModel ||
                (Boolean(prod.modelCode) && existingCode === prod.modelCode!.trim().toLowerCase());
              return modelMatches && existingColor === normColor;
            })
          : undefined;

      if (duplicateMatch) {
        const addQty = Math.max(1, typeof prod.stock === 'number' ? Math.floor(prod.stock) : 1);
        const curQty = typeof duplicateMatch.stock === 'number' ? Math.max(0, Math.floor(duplicateMatch.stock)) : 1;
        const nextStock = curQty + addQty;
        const nextCalib = { ...(duplicateMatch.modelCalibration || {}), stock: nextStock };
        const mergedProduct: Product & { mergedStockDuplicate?: boolean } = {
          ...duplicateMatch,
          stock: nextStock,
          modelCalibration: nextCalib,
          mergedStockDuplicate: true,
        };
        const nextList = productsRef.current.map((p) => (p.id === duplicateMatch.id ? mergedProduct : p));
        productsRef.current = nextList;
        setProducts(nextList);
        await logAudit(
          'دمج مخزون مكرر',
          `تم دمج +${addQty} قطعة لـ ${duplicateMatch.name} (${duplicateMatch.modelCode || duplicateMatch.code}) -> الرصيد ${nextStock}`,
          prod.shopId
        );
        if (supabase) {
          try {
            const { error } = await supabase.from('products').update({ stock: nextStock }).eq('id', duplicateMatch.id);
            if (error) {
              await supabase.from('products').update({ model_calibration: nextCalib }).eq('id', duplicateMatch.id);
            }
          } catch {
            // Optional column fallback
          }
          invalidateCache('products:');
        }
        return mergedProduct;
      }

      const tempId = generateId('p');
      const colorsArr = prod.frameColors?.length
        ? prod.frameColors
        : prod.availableColors?.length
        ? prod.availableColors
        : [prod.frame];
      const frontImgUrl = prod.processedImage || images[0]?.imageUrl || undefined;
      const extraImgs = prod.additionalImages?.length
        ? prod.additionalImages
        : images.filter((im) => im.kind === 'gallery').map((im) => im.imageUrl);
      const model3d = prod.model3dUrl || prod.glbUrl || undefined;

      const normalizedProd: Omit<Product, 'id'> = {
        ...prod,
        tryonMode: prod.tryonMode || (model3d ? '3d' : '2d'),
        processedImage: frontImgUrl,
        additionalImages: extraImgs,
        model3dUrl: model3d,
        modelCalibration: prod.modelCalibration || {},
        frameColors: colorsArr,
        availableColors: colorsArr,
        availableSizes: prod.availableSizes?.length ? prod.availableSizes : ['Small', 'Medium', 'Large'],
        isPublished: prod.isPublished !== false,
        stock: prod.stock !== undefined ? prod.stock : 1,
        isNewCollection: prod.isNewCollection,
        newCollectionUntil: prod.newCollectionUntil,
      };
      normalizedProd.modelCalibration = {
        ...(normalizedProd.modelCalibration || {}),
        stock: normalizedProd.stock,
        ...(normalizedProd.isNewCollection ? { isNewCollection: true, newCollectionUntil: normalizedProd.newCollectionUntil } : {}),
      };
      const fullProd: Product = {
        ...normalizedProd,
        id: tempId,
        images: images.map((im) => ({ ...im, productId: tempId })),
      };
      const nextProductsList = [...productsRef.current, fullProd];
      productsRef.current = nextProductsList;
      setProducts(nextProductsList);
      await logAudit('إضافة نظارة', `تمت إضافة ${prod.name} (${prod.code})`, prod.shopId);

      if (supabase) {
        const salePriceVal = typeof normalizedProd.salePrice === 'number' && !isNaN(normalizedProd.salePrice) && normalizedProd.salePrice > 0 ? normalizedProd.salePrice : null;
        const basePayload = {
          ...(tempId.includes('-') && tempId.length === 36 ? { id: tempId } : {}),
          shop_id: prod.shopId,
          code: prod.code,
          name: prod.name,
          type: prod.type,
          cat: prod.cat,
          price: prod.price,
          sale_price: salePriceVal,
          discount_pct: prod.disc || 0,
          frame_color: prod.frame,
          lens_color: prod.lens,
          shapes: prod.shapes,
          glb_url: model3d || null,
        };
        const extPayload = {
          ...basePayload,
          description: normalizedProd.description || '',
          tryon_mode: normalizedProd.tryonMode,
          processed_image: normalizedProd.processedImage || null,
          additional_images: normalizedProd.additionalImages || [],
          model_3d_url: normalizedProd.model3dUrl || null,
          model_calibration: normalizedProd.modelCalibration || {},
          frame_colors: normalizedProd.frameColors || [],
          available_colors: normalizedProd.availableColors || [],
          available_sizes: normalizedProd.availableSizes || ['Small', 'Medium', 'Large'],
          is_published: normalizedProd.isPublished,
          sale_price: salePriceVal,
        };
        const extV5Payload = {
          ...extPayload,
          frame_type: normalizedProd.frameType || null,
          sub_category: normalizedProd.subCategory || null,
          image_path: normalizedProd.imagePath || null,
          front_catalog_path: normalizedProd.frontCatalogPath || null,
          side_image_path: normalizedProd.sideImagePath || null,
          clip_on_image_path: normalizedProd.clipOnImagePath || null,
          clip_on_front_catalog_path: normalizedProd.clipOnFrontCatalogPath || null,
          clip_on_side_image_path: normalizedProd.clipOnSideImagePath || null,
          aspect_ratio: normalizedProd.aspectRatio || null,
          lens_width_mm: normalizedProd.lensWidthMm ?? normalizedProd.modelCalibration?.lensWidthMm ?? null,
          bridge_width_mm: normalizedProd.bridgeWidthMm ?? normalizedProd.modelCalibration?.bridgeWidthMm ?? null,
          temple_length_mm: normalizedProd.templeLengthMm ?? normalizedProd.modelCalibration?.templeLengthMm ?? null,
          total_frame_width_mm:
            normalizedProd.totalFrameWidthMm ?? normalizedProd.modelCalibration?.totalFrameWidthMm ?? null,
          frame_hex_color: normalizedProd.frameHexColor || null,
          frame_opacity: normalizedProd.frameOpacity ?? null,
          sale_price: salePriceVal,
        };

        let insRes = await supabase.from('products').insert(extV5Payload).select('id').single();
        if (insRes.error) {
          const { lens_width_mm: _l, bridge_width_mm: _b, temple_length_mm: _t, total_frame_width_mm: _w, ...extV5Fallback } = extV5Payload;
          insRes = await supabase.from('products').insert(extV5Fallback).select('id').single();
        }
        if (insRes.error) {
          insRes = await supabase.from('products').insert(extPayload).select('id').single();
        }
        if (insRes.error) {
          logSupabaseError('addProduct', insRes.error);
          const errMsg = insRes.error.message || '';
          if (errMsg.includes('PENDING_PRODUCT_LIMIT') || errMsg.includes('3 products') || errMsg.includes('معلقة')) {
            throw new Error('لا يمكن إضافة أكثر من 3 منتجات في الباقة المعلقة بانتظار تفعيل الإدارة. يرجى انتظار التفعيل أو التواصل مع الدعم.');
          }
          throw new Error(formatSupabaseError(insRes.error, 'تعذر حفظ المنتج'));
        }
        const inserted = insRes.data;

        if (inserted?.id) {
          const finalId = inserted.id;
          const syncedImages = images.map((im) => ({ ...im, productId: finalId }));
          if (finalId !== tempId) {
            setProducts((a) =>
              a.map((p) => (p.id === tempId ? { ...p, id: finalId, images: syncedImages } : p))
            );
          }
          if (syncedImages.length) {
            const imgRows = syncedImages.map((im, idx) => ({
              product_id: finalId,
              shop_id: prod.shopId,
              angle_yaw: im.angleYaw,
              label: im.label,
              image_url: im.imageUrl,
              original_image_url: im.originalImageUrl || null,
              lens_mask_url: im.lensMaskUrl || null,
              kind: im.kind || 'front_tryon',
              sort_order: idx,
            }));
            const imgIns = await supabase.from('product_images').insert(imgRows);
            if (imgIns.error) {
              await supabase.from('product_images').insert(
                syncedImages.map((im, idx) => ({
                  product_id: finalId,
                  shop_id: prod.shopId,
                  angle_yaw: im.angleYaw,
                  label: im.label,
                  image_url: im.imageUrl,
                  lens_mask_url: im.lensMaskUrl || null,
                  sort_order: idx,
                }))
              );
            }
          }
          invalidateCache('products:');
          invalidateCache('admin-stats:');
          return { ...fullProd, id: finalId, images: syncedImages };
        }
        invalidateCache('products:');
        invalidateCache('admin-stats:');
      }
      return fullProd;
    },
    [logAudit]
  );

  const addProductsBulk = useCallback(
    async (items: { prod: Omit<Product, 'id'>; images?: ProductImage[] }[]): Promise<Product[]> => {
      if (!items.length) return [];
      const prepared = items.map(({ prod, images = [] }) => {
        const tempId = generateId('p');
        const colorsArr = prod.frameColors?.length
          ? prod.frameColors
          : prod.availableColors?.length
          ? prod.availableColors
          : [prod.frame];
        const frontImgUrl = prod.processedImage || images[0]?.imageUrl || undefined;
        const extraImgs = prod.additionalImages?.length
          ? prod.additionalImages
          : images.filter((im) => im.kind === 'gallery').map((im) => im.imageUrl);
        const model3d = prod.model3dUrl || prod.glbUrl || undefined;

        const normalizedProd: Omit<Product, 'id'> = {
          ...prod,
          tryonMode: prod.tryonMode || '3d',
          processedImage: frontImgUrl,
          additionalImages: extraImgs,
          model3dUrl: model3d,
          modelCalibration: prod.modelCalibration || {},
          frameColors: colorsArr,
          availableColors: colorsArr,
          availableSizes: prod.availableSizes?.length ? prod.availableSizes : ['Small', 'Medium', 'Large'],
          isPublished: prod.isPublished !== false,
          stock: prod.stock !== undefined ? prod.stock : 1,
          isNewCollection: prod.isNewCollection,
          newCollectionUntil: prod.newCollectionUntil,
        };
        normalizedProd.modelCalibration = {
          ...(normalizedProd.modelCalibration || {}),
          stock: normalizedProd.stock,
          ...(normalizedProd.isNewCollection ? { isNewCollection: true, newCollectionUntil: normalizedProd.newCollectionUntil } : {}),
        };
        const fullProd: Product = {
          ...normalizedProd,
          id: tempId,
          images: images.map((im) => ({ ...im, productId: tempId })),
        };
        return { fullProd, normalizedProd, images };
      });

      setProducts((prev) => [...prev, ...prepared.map((x) => x.fullProd)]);
      await logAudit('رفع جماعي 3D', `تمت إضافة ${prepared.length} نظارة 3D للكتالوج`, items[0].prod.shopId);

      if (supabase) {
        const CHUNK_SIZE = 25;
        const finalProducts = [...prepared.map((x) => x.fullProd)];
        for (let i = 0; i < prepared.length; i += CHUNK_SIZE) {
          const slice = prepared.slice(i, i + CHUNK_SIZE);
          const extRows = slice.map(({ fullProd, normalizedProd }) => ({
            ...(fullProd.id.includes('-') && fullProd.id.length === 36 ? { id: fullProd.id } : {}),
            shop_id: normalizedProd.shopId,
            code: normalizedProd.code,
            name: normalizedProd.name,
            description: normalizedProd.description || '',
            type: normalizedProd.type,
            cat: normalizedProd.cat,
            price: normalizedProd.price,
            sale_price: normalizedProd.salePrice && normalizedProd.salePrice > 0 ? normalizedProd.salePrice : null,
            discount_pct: normalizedProd.disc || 0,
            frame_color: normalizedProd.frame,
            lens_color: normalizedProd.lens,
            shapes: normalizedProd.shapes,
            glb_url: normalizedProd.model3dUrl || null,
            tryon_mode: normalizedProd.tryonMode,
            processed_image: normalizedProd.processedImage || null,
            additional_images: normalizedProd.additionalImages || [],
            model_3d_url: normalizedProd.model3dUrl || null,
            model_calibration: normalizedProd.modelCalibration || {},
            frame_colors: normalizedProd.frameColors || [],
            available_colors: normalizedProd.availableColors || [],
            available_sizes: normalizedProd.availableSizes || ['Small', 'Medium', 'Large'],
            is_published: normalizedProd.isPublished,
          }));

          const extV5Rows = slice.map(({ normalizedProd }, idx) => ({
            ...extRows[idx],
            frame_type: normalizedProd.frameType || null,
            sub_category: normalizedProd.subCategory || null,
            image_path: normalizedProd.imagePath || null,
            front_catalog_path: normalizedProd.frontCatalogPath || null,
            side_image_path: normalizedProd.sideImagePath || null,
            clip_on_image_path: normalizedProd.clipOnImagePath || null,
            clip_on_front_catalog_path: normalizedProd.clipOnFrontCatalogPath || null,
            clip_on_side_image_path: normalizedProd.clipOnSideImagePath || null,
            aspect_ratio: normalizedProd.aspectRatio ?? null,
            lens_width_mm: normalizedProd.lensWidthMm ?? normalizedProd.modelCalibration?.lensWidthMm ?? null,
            bridge_width_mm: normalizedProd.bridgeWidthMm ?? normalizedProd.modelCalibration?.bridgeWidthMm ?? null,
            temple_length_mm: normalizedProd.templeLengthMm ?? normalizedProd.modelCalibration?.templeLengthMm ?? null,
            total_frame_width_mm:
              normalizedProd.totalFrameWidthMm ?? normalizedProd.modelCalibration?.totalFrameWidthMm ?? null,
            frame_hex_color: normalizedProd.frameHexColor || null,
            frame_opacity: normalizedProd.frameOpacity ?? null,
          }));

          let insRes = await supabase.from('products').insert(extV5Rows).select('id');
          if (insRes.error) {
            const fallbackRows = extV5Rows.map(({ lens_width_mm: _l, bridge_width_mm: _b, temple_length_mm: _t, total_frame_width_mm: _w, ...rest }) => rest);
            insRes = await supabase.from('products').insert(fallbackRows).select('id');
          }
          if (insRes.error) {
            insRes = await supabase.from('products').insert(extRows).select('id');
          }
          if (!insRes.error && insRes.data?.length) {
            const imgBatch: any[] = [];
            insRes.data.forEach((row: { id: string }, idx: number) => {
              const target = slice[idx];
              const finalId = row.id;
              const origIdx = i + idx;
              const syncedImages = target.images.map((im) => ({ ...im, productId: finalId }));
              finalProducts[origIdx] = { ...target.fullProd, id: finalId, images: syncedImages };
              syncedImages.forEach((im, imIdx) => {
                imgBatch.push({
                  product_id: finalId,
                  shop_id: target.normalizedProd.shopId,
                  angle_yaw: im.angleYaw,
                  label: im.label,
                  image_url: im.imageUrl,
                  original_image_url: im.originalImageUrl || null,
                  lens_mask_url: im.lensMaskUrl || null,
                  kind: im.kind || 'front_tryon',
                  sort_order: imIdx,
                });
              });
            });
            if (imgBatch.length) {
              await supabase.from('product_images').insert(imgBatch);
            }
          }
        }
        setProducts((prev) => {
          const map = new Map(finalProducts.map((p) => [p.code + '|' + p.shopId, p]));
          return prev.map((p) => map.get(p.code + '|' + p.shopId) || p);
        });
        invalidateCache('products:');
        invalidateCache('admin-stats:');
        return finalProducts;
      }

      return prepared.map((x) => x.fullProd);
    },
    [logAudit]
  );

  const updateProduct = useCallback(
    async (
      productId: string,
      patch: Partial<Omit<Product, 'id' | 'shopId'>>,
      replacedImages?: ProductImage[]
    ): Promise<Product | null> => {
      const existing = products.find((p) => p.id === productId);
      if (!existing) return null;

      const mergedColors = patch.frameColors || patch.availableColors;
      const resolvedModel3d = patch.model3dUrl !== undefined ? patch.model3dUrl : patch.glbUrl;

      const updated: Product = {
        ...existing,
        ...patch,
        ...(mergedColors ? { frameColors: mergedColors, availableColors: mergedColors } : {}),
        ...(resolvedModel3d !== undefined ? { model3dUrl: resolvedModel3d, glbUrl: resolvedModel3d } : {}),
        images: replacedImages !== undefined ? replacedImages.map((im) => ({ ...im, productId })) : existing.images,
      };
      setProducts((a) => a.map((p) => (p.id === productId ? updated : p)));
      await logAudit('تعديل نظارة', `تم تعديل ${updated.name} (${updated.code})`, existing.shopId);

      if (supabase) {
        const baseUpdate: Record<string, any> = {};
        if (patch.code !== undefined) baseUpdate.code = patch.code;
        if (patch.name !== undefined) baseUpdate.name = patch.name;
        if (patch.type !== undefined) baseUpdate.type = patch.type;
        if (patch.cat !== undefined) baseUpdate.cat = patch.cat;
        if (patch.price !== undefined) baseUpdate.price = patch.price;
        if (patch.salePrice !== undefined) baseUpdate.sale_price = patch.salePrice && patch.salePrice > 0 ? patch.salePrice : null;
        if (patch.disc !== undefined) baseUpdate.discount_pct = patch.disc;
        if (patch.frame !== undefined) baseUpdate.frame_color = patch.frame;
        if (patch.lens !== undefined) baseUpdate.lens_color = patch.lens;
        if (patch.shapes !== undefined) baseUpdate.shapes = patch.shapes;
        if (resolvedModel3d !== undefined) baseUpdate.glb_url = resolvedModel3d || null;

        const extUpdate: Record<string, any> = {
          ...baseUpdate,
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.tryonMode !== undefined ? { tryon_mode: patch.tryonMode } : {}),
          ...(patch.processedImage !== undefined ? { processed_image: patch.processedImage || null } : {}),
          ...(patch.additionalImages !== undefined ? { additional_images: patch.additionalImages } : {}),
          ...(resolvedModel3d !== undefined ? { model_3d_url: resolvedModel3d || null } : {}),
          ...(patch.modelCalibration !== undefined ? { model_calibration: patch.modelCalibration } : {}),
          ...(mergedColors !== undefined ? { frame_colors: mergedColors, available_colors: mergedColors } : {}),
          ...(patch.availableSizes !== undefined ? { available_sizes: patch.availableSizes } : {}),
          ...(patch.isPublished !== undefined ? { is_published: patch.isPublished } : {}),
          ...(patch.salePrice !== undefined ? { sale_price: patch.salePrice && patch.salePrice > 0 ? patch.salePrice : null } : {}),
        };

        const extV5Update: Record<string, any> = {
          ...extUpdate,
          ...(patch.frameType !== undefined ? { frame_type: patch.frameType } : {}),
          ...(patch.subCategory !== undefined ? { sub_category: patch.subCategory } : {}),
          ...(patch.imagePath !== undefined ? { image_path: patch.imagePath || null } : {}),
          ...(patch.frontCatalogPath !== undefined ? { front_catalog_path: patch.frontCatalogPath || null } : {}),
          ...(patch.sideImagePath !== undefined ? { side_image_path: patch.sideImagePath || null } : {}),
          ...(patch.clipOnImagePath !== undefined ? { clip_on_image_path: patch.clipOnImagePath || null } : {}),
          ...(patch.clipOnFrontCatalogPath !== undefined
            ? { clip_on_front_catalog_path: patch.clipOnFrontCatalogPath || null }
            : {}),
          ...(patch.clipOnSideImagePath !== undefined
            ? { clip_on_side_image_path: patch.clipOnSideImagePath || null }
            : {}),
          ...(patch.aspectRatio !== undefined ? { aspect_ratio: patch.aspectRatio } : {}),
          ...(patch.lensWidthMm !== undefined ? { lens_width_mm: patch.lensWidthMm } : {}),
          ...(patch.bridgeWidthMm !== undefined ? { bridge_width_mm: patch.bridgeWidthMm } : {}),
          ...(patch.templeLengthMm !== undefined ? { temple_length_mm: patch.templeLengthMm } : {}),
          ...(patch.totalFrameWidthMm !== undefined ? { total_frame_width_mm: patch.totalFrameWidthMm } : {}),
          ...(patch.frameHexColor !== undefined ? { frame_hex_color: patch.frameHexColor } : {}),
          ...(patch.frameOpacity !== undefined ? { frame_opacity: patch.frameOpacity } : {}),
          ...(patch.salePrice !== undefined ? { sale_price: patch.salePrice && patch.salePrice > 0 ? patch.salePrice : null } : {}),
        };

        if (Object.keys(extV5Update).length > 0) {
          let upRes = await supabase.from('products').update(extV5Update).eq('id', productId);
          if (upRes.error) {
            const { lens_width_mm: _l, bridge_width_mm: _b, temple_length_mm: _t, total_frame_width_mm: _w, ...extV5Fallback } = extV5Update;
            if (Object.keys(extV5Fallback).length > 0) {
              upRes = await supabase.from('products').update(extV5Fallback).eq('id', productId);
            }
          }
          if (upRes.error && Object.keys(extUpdate).length > 0) {
            upRes = await supabase.from('products').update(extUpdate).eq('id', productId);
          }
          if (upRes.error && Object.keys(baseUpdate).length > 0) {
            await supabase.from('products').update(baseUpdate).eq('id', productId);
          }
        }

        if (replacedImages !== undefined) {
          await supabase.from('product_images').delete().eq('product_id', productId);
          if (replacedImages.length > 0) {
            const imgRows = replacedImages.map((im, idx) => ({
              product_id: productId,
              shop_id: existing.shopId,
              angle_yaw: im.angleYaw,
              label: im.label,
              image_url: im.imageUrl,
              original_image_url: im.originalImageUrl || null,
              lens_mask_url: im.lensMaskUrl || null,
              kind: im.kind || 'front_tryon',
              sort_order: idx,
            }));
            const imgIns = await supabase.from('product_images').insert(imgRows);
            if (imgIns.error) {
              await supabase.from('product_images').insert(
                replacedImages.map((im, idx) => ({
                  product_id: productId,
                  shop_id: existing.shopId,
                  angle_yaw: im.angleYaw,
                  label: im.label,
                  image_url: im.imageUrl,
                  lens_mask_url: im.lensMaskUrl || null,
                  sort_order: idx,
                }))
              );
            }
          }
        }
        invalidateCache('products:');
      }
      return updated;
    },
    [logAudit, products]
  );

  const updateProductStock = useCallback(
    async (productId: string, delta: number) => {
      const target = products.find((p) => p.id === productId);
      if (!target) return;
      const currentStock = target.stock !== undefined ? target.stock : 1;
      const nextStock = Math.max(0, currentStock + delta);
      const nextCalib = { ...(target.modelCalibration || {}), stock: nextStock };
      setProducts((a) =>
        a.map((p) => (p.id === productId ? { ...p, stock: nextStock, modelCalibration: nextCalib } : p))
      );
      if (supabase) {
        try {
          const { error } = await supabase.from('products').update({ stock: nextStock }).eq('id', productId);
          if (error) {
            await supabase.from('products').update({ model_calibration: nextCalib }).eq('id', productId);
          }
        } catch {
          // Optional column fallback
        }
        invalidateCache('products:');
      }
    },
    [products]
  );

  const updateProductsBatch = useCallback(
    async (updates: { productId: string; patch: Partial<Omit<Product, 'id' | 'shopId'>> }[]) => {
      if (!updates.length) return;
      const patchMap = new Map(updates.map((u) => [u.productId, u.patch]));
      setProducts((prev) =>
        prev.map((p) => {
          const patch = patchMap.get(p.id);
          return patch ? { ...p, ...patch } : p;
        })
      );
      if (supabase) {
        for (let i = 0; i < updates.length; i += 20) {
          const chunk = updates.slice(i, i + 20);
          await Promise.all(
            chunk.map(({ productId, patch }) =>
              supabase!
                .from('products')
                .update({
                  ...(patch.price !== undefined ? { price: patch.price } : {}),
                  ...(patch.description !== undefined ? { description: patch.description } : {}),
                  ...(patch.modelCalibration !== undefined ? { model_calibration: patch.modelCalibration } : {}),
                  ...(patch.availableSizes !== undefined ? { available_sizes: patch.availableSizes } : {}),
                  ...(patch.isPublished !== undefined ? { is_published: patch.isPublished } : {}),
                })
                .eq('id', productId)
            )
          );
        }
        invalidateCache('products:');
      }
    },
    []
  );

  const toggleProductPublished = useCallback(
    async (productId: string) => {
      const target = products.find((p) => p.id === productId);
      if (!target) return;
      const nextPub = target.isPublished === false;
      await updateProduct(productId, { isPublished: nextPub });
    },
    [products, updateProduct]
  );

  const softDeleteProductByCode = useCallback(
    async (shopId: string, rawCode: string) => {
      const c = rawCode.trim().toUpperCase();
      if (!c) return { ok: false, error: 'اكتب كود النظارة' };
      const shopProds = products.filter((x) => x.shopId === shopId && !x.isDeleted);
      const found = shopProds.find((x) => (x.code || '').toUpperCase() === c);
      if (!found) return { ok: false, error: `لا توجد نظارة بالكود ${c}` };
      if (shopProds.length < 2) return { ok: false, error: 'لازم تفضل نظارة واحدة على الأقل في المتجر' };

      setProducts((a) => a.filter((x) => x.id !== found.id));
      await logAudit('حذف نظارة بالكود', `حذف ${found.name} (${found.code}) بعد البيع`, shopId);

      if (supabase && sessionRef.current?.userId) {
        const { error: delErr } = await supabase
          .from('products')
          .update({ is_deleted: true, deleted_at: new Date().toISOString() })
          .eq('id', found.id);
        if (delErr) {
          logSupabaseError('softDeleteProductByCode', delErr);
          return { ok: false, error: formatSupabaseError(delErr, 'تعذر حذف النظارة') };
        }
        invalidateCache('products:');
        invalidateCache('admin-stats:');
      }
      return { ok: true, product: found };
    },
    [products, logAudit]
  );

  const softDeleteProductById = useCallback(
    async (productId: string) => {
      const target = products.find((p) => p.id === productId);
      setProducts((a) => a.filter((x) => x.id !== productId));
      if (target) {
        await logAudit('حذف نظارة', `حذف ${target.name} (${target.code})`, target.shopId);
      }
      if (supabase && sessionRef.current?.userId) {
        const { error } = await supabase
          .from('products')
          .update({ is_deleted: true, deleted_at: new Date().toISOString() })
          .eq('id', productId);
        if (error) {
          logSupabaseError('softDeleteProductById', error);
          toast(formatSupabaseError(error, 'تعذر حذف النظارة'));
        }
        invalidateCache('products:');
        invalidateCache('admin-stats:');
      }
    },
    [products, logAudit, toast]
  );

  const updateProductDiscount = useCallback(
    async (productId: string, disc: number) => {
      const target = products.find((p) => p.id === productId);
      setProducts((a) => a.map((x) => (x.id === productId ? { ...x, disc } : x)));
      if (target) {
        await logAudit('تعديل خصم', `تطبيق خصم ${disc}% على ${target.name}`, target.shopId);
      }
      if (supabase && sessionRef.current?.userId) {
        const { error } = await supabase.from('products').update({ discount_pct: disc }).eq('id', productId);
        if (error) {
          logSupabaseError('updateProductDiscount', error);
          toast(formatSupabaseError(error, 'تعذر تحديث الخصم'));
        }
        invalidateCache('products:');
      }
    },
    [products, logAudit, toast]
  );

  const addProductReview = useCallback(
    async (input: {
      productId: string;
      shopId: string;
      authorName: string;
      rating: number;
      comment: string;
    }): Promise<ProductReview> => {
      const review: ProductReview = {
        id: generateId('rev'),
        productId: input.productId,
        shopId: input.shopId,
        authorName: input.authorName.trim(),
        rating: Math.max(1, Math.min(5, Math.round(input.rating))),
        comment: input.comment.trim(),
        createdAt: new Date().toISOString(),
      };
      setReviews((prev) => [review, ...prev]);

      // Attach review rating & comment onto matching CRM customer history if found
      const normAuthor = review.authorName.toLowerCase();
      let matchedCrmId: string | null = null;
      setCrmCustomers((prev) => {
        let updated = false;
        return prev.map((c) => {
          if (updated || c.shopId !== review.shopId) return c;
          const byProd = Boolean(c.productId && c.productId === review.productId && !c.rating);
          const byName = c.customerName.trim().toLowerCase() === normAuthor;
          if (byProd || byName) {
            updated = true;
            matchedCrmId = c.id;
            return { ...c, rating: review.rating, reviewComment: review.comment };
          }
          return c;
        });
      });

      if (supabase) {
        const { error: revErr } = await supabase.from('frame_reviews').insert({
          id: review.id.length === 36 ? review.id : undefined,
          product_id: review.productId,
          shop_id: review.shopId,
          author_name: review.authorName,
          rating: review.rating,
          comment: review.comment,
        });
        if (revErr) {
          logSupabaseError('addProductReview', revErr);
          setReviews((prev) => prev.filter((r) => r.id !== review.id));
          if (matchedCrmId) {
            setCrmCustomers((prev) =>
              prev.map((c) => (c.id === matchedCrmId ? { ...c, rating: undefined, reviewComment: undefined } : c))
            );
          }
          throw new Error(formatSupabaseError(revErr, 'تعذر إرسال التقييم، حاول مرة أخرى'));
        }
        if (matchedCrmId) {
          try {
            const { error: crmUpdErr } = await supabase
              .from('crm_customers')
              .update({ rating: review.rating, review_comment: review.comment })
              .eq('id', matchedCrmId);
            if (crmUpdErr) logSupabaseError('addProductReview:crmUpdate', crmUpdErr);
          } catch (err) {
            logSupabaseError('addProductReview:crmUpdateCatch', err);
          }
          invalidateCache('crm:');
        }
        invalidateCache(`products:detail:${review.productId}`);
      }
      return review;
    },
    []
  );

  const syncCatalogItem = useCallback(
    async (kind: 'lens' | 'brand' | 'extra', shopId: string, op: 'upsert' | 'delete', item: any) => {
      const table = kind === 'lens' ? 'lens_types' : kind === 'brand' ? 'brands' : 'extras';
      await logAudit(
        op === 'delete' ? 'حذف من الكتالوج' : 'تحديث كتالوج العدسات',
        `${kind}: ${item.name} (${item.price} ج.م)`,
        shopId
      );
      if (!supabase || !sessionRef.current?.userId) return;
      if (op === 'delete') {
        const { error } = await supabase.from(table).delete().eq('shop_id', shopId).eq('id', item.id);
        if (error) {
          logSupabaseError(`syncCatalogItem:delete:${table}`, error);
          toast(formatSupabaseError(error, 'تعذر حذف العنصر من الكتالوج'));
        }
      } else {
        const { error } = await supabase.from(table).upsert({
          id: item.id,
          shop_id: shopId,
          name_ar: item.name,
          ...(kind !== 'extra' ? { name_en: item.en || '' } : {}),
          ...(kind === 'lens' ? { description: item.desc || '', icon: item.icon || 'eye' } : {}),
          price: item.price,
          discount_pct: item.disc || 0,
          is_active: item.on !== false,
        });
        if (error) {
          logSupabaseError(`syncCatalogItem:upsert:${table}`, error);
          toast(formatSupabaseError(error, 'تعذر حفظ عنصر الكتالوج'));
        }
      }
      invalidateCache(`catalog:${shopId}`);
    },
    [logAudit, toast]
  );

  const addCrmCustomer = useCallback(async (input: Omit<CrmCustomer, 'id'>): Promise<CrmCustomer> => {
    const rec: CrmCustomer = {
      ...input,
      id: generateId('crm'),
    };
    setCrmCustomers((prev) => [rec, ...prev]);
    if (supabase) {
      const baseRow = {
        shop_id: rec.shopId,
        customer_name: rec.customerName,
        phone: rec.phone,
        product_id: rec.productId || null,
        product_name: rec.productName,
        lens_summary: rec.lensSummary || '',
        pd: rec.pd || '',
        order_date: rec.orderDate,
        notes: rec.notes || '',
      };
      const res = await supabase.from('crm_customers').insert({
        ...baseRow,
        ...(rec.pricePaid !== undefined ? { price_paid: rec.pricePaid } : {}),
        ...(rec.rating !== undefined ? { rating: rec.rating } : {}),
        ...(rec.reviewComment !== undefined ? { review_comment: rec.reviewComment } : {}),
      });
      if (res.error) {
        logSupabaseError('addCrmCustomer:ext', res.error);
        const msgUpper = `${res.error.message || ''} ${res.error.details || ''} ${res.error.code || ''}`.toUpperCase();
        const isOptionalColErr =
          res.error.code === '42703' ||
          res.error.code === 'PGRST204' ||
          msgUpper.includes('COLUMN') ||
          msgUpper.includes('SCHEMA CACHE');
        if (!isOptionalColErr) {
          setCrmCustomers((prev) => prev.filter((c) => c.id !== rec.id));
          throw new Error(formatSupabaseError(res.error, 'تعذر تسجيل بيانات العميل، حاول مرة أخرى'));
        }
        const fallbackRes = await supabase.from('crm_customers').insert(baseRow);
        if (fallbackRes.error) {
          logSupabaseError('addCrmCustomer:base', fallbackRes.error);
          setCrmCustomers((prev) => prev.filter((c) => c.id !== rec.id));
          throw new Error(formatSupabaseError(fallbackRes.error, 'تعذر تسجيل بيانات العميل، حاول مرة أخرى'));
        }
      }
      invalidateCache('crm:');
      invalidateCache('admin-stats:');
    }
    return rec;
  }, []);

  const markCrmRecallSent = useCallback(async (id: string, type: 'review' | '6m' | '12m') => {
    const now = new Date().toISOString();
    setCrmCustomers((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        if (type === 'review') return { ...c, recallReviewSentAt: now };
        if (type === '6m') return { ...c, recall6mSentAt: now };
        return { ...c, recall12mSentAt: now };
      })
    );
    if (supabase && sessionRef.current?.userId) {
      try {
        const colPatch =
          type === 'review'
            ? { recall_review_sent_at: now }
            : type === '6m'
            ? { recall_6m_sent_at: now }
            : { recall_12m_sent_at: now };
        const { error } = await supabase.from('crm_customers').update(colPatch).eq('id', id);
        if (error) logSupabaseError('markCrmRecallSent', error);
        invalidateCache('crm:');
      } catch (err) {
        logSupabaseError('markCrmRecallSent:catch', err);
      }
    }
  }, []);

  const addInquiry = useCallback(
    async (q: Inquiry) => {
      addMyInquiryId(q.id);
      setInq((a) => [q, ...a]);

      // Auto-decrement matching product stock by 1 (minimum 0)
      const frameTokens = (q.frameName || '')
        .split(' + ')
        .map((s) => s.replace(/\s*\((Small|Medium|Large)\)\s*$/i, '').trim())
        .filter(Boolean);
      const matchedProds = products.filter(
        (p) =>
          p.shopId === q.shopId &&
          !p.isDeleted &&
          frameTokens.some((tok) => tok === p.name || tok === p.code)
      );
      if (matchedProds.length > 0) {
        setProducts((prev) =>
          prev.map((p) => {
            if (!matchedProds.some((mp) => mp.id === p.id)) return p;
            const curStock = p.stock !== undefined ? p.stock : 1;
            const nextStock = Math.max(0, curStock - 1);
            return {
              ...p,
              stock: nextStock,
              modelCalibration: { ...(p.modelCalibration || {}), stock: nextStock },
            };
          })
        );
        if (supabase && sessionRef.current?.userId) {
          for (const mp of matchedProds) {
            const nextStock = Math.max(0, (mp.stock !== undefined ? mp.stock : 1) - 1);
            const nextCalib = { ...(mp.modelCalibration || {}), stock: nextStock };
            try {
              const { error } = await supabase.from('products').update({ stock: nextStock }).eq('id', mp.id);
              if (error) {
                await supabase.from('products').update({ model_calibration: nextCalib }).eq('id', mp.id);
              }
            } catch {
              // ignore optional column failure
            }
          }
        }
      }

      // Automatically record customer in Merchant Optical CRM on every order/inquiry
      if (q.cust && q.phone) {
        try {
          await addCrmCustomer({
            shopId: q.shopId,
            customerName: q.cust,
            phone: q.phone,
            productId: matchedProds[0]?.id,
            productName: q.frameName,
            lensSummary: `${q.lensName}${q.extrasTxt && q.extrasTxt !== 'بدون إضافات' ? ' · ' + q.extrasTxt : ''}`,
            pd: q.pd || '',
            pricePaid: q.final || q.price,
            orderDate: new Date().toISOString(),
            notes: q.notes || '',
          });
        } catch (crmErr) {
          setInq((a) => a.filter((x) => x.id !== q.id));
          throw crmErr;
        }
      }
      if (supabase) {
        const { error: inqErr } = await supabase.from('inquiries').insert({
          ref_code: q.id,
          shop_id: q.shopId,
          kind: q.kind,
          customer_name: q.cust,
          phone: q.phone,
          frame_name: q.frameName,
          frame_type: q.type,
          frame_color: q.frame,
          lens_color: q.lens,
          lens_name: q.lensName,
          brand_name: q.brandName,
          extras_txt: q.extrasTxt,
          frame_price: q.fp,
          lens_price: q.lensPrice,
          add_price: q.add,
          initial_price: q.price,
          rx_image_url: q.img,
          pd: q.pd,
          notes: q.notes,
          status: q.status,
          stage: q.stage || 'review',
          payment_method: q.pay || null,
        });
        if (inqErr) {
          logSupabaseError('addInquiry', inqErr);
          setInq((a) => a.filter((x) => x.id !== q.id));
          throw new Error(formatSupabaseError(inqErr, 'تعذر إرسال الطلب، حاول مرة أخرى'));
        }
        invalidateCache('inquiries:');
        invalidateCache('products:');
        invalidateCache('admin-stats:');
      }
    },
    [addCrmCustomer, products]
  );

  const updateInquiry = useCallback(
    async (id: string, patch: Partial<Inquiry>) => {
      const prevInq = inq.find((x) => x.id === id);
      setInq((a) => a.map((x) => (x.id === id ? { ...x, ...patch } : x)));
      if (patch.final !== undefined && prevInq) {
        setCrmCustomers((prev) => {
          let synced = false;
          return prev.map((c) => {
            if (synced || c.shopId !== prevInq.shopId) return c;
            if (c.phone === prevInq.phone && c.customerName === prevInq.cust) {
              synced = true;
              return { ...c, pricePaid: patch.final };
            }
            return c;
          });
        });
      }
      if (supabase && sessionRef.current?.userId) {
        const { error } = await supabase
          .from('inquiries')
          .update({
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            ...(patch.final !== undefined ? { final_price: patch.final } : {}),
            ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
            ...(patch.alt !== undefined ? { alt_to: patch.alt } : {}),
            ...(patch.altFrom !== undefined ? { alt_from: patch.altFrom } : {}),
            ...(patch.lensName !== undefined ? { lens_name: patch.lensName } : {}),
            ...(patch.lensPrice !== undefined ? { lens_price: patch.lensPrice } : {}),
            ...(patch.price !== undefined ? { initial_price: patch.price } : {}),
          })
          .eq('ref_code', id);
        if (error) {
          logSupabaseError('updateInquiry', error);
          toast(formatSupabaseError(error, 'تعذر تحديث الطلب'));
        }
        invalidateCache('inquiries:');
        invalidateCache('crm:');
      }
    },
    [inq, toast]
  );

  const enterShopAsMerchant = useCallback(
    async (s: Shop) => {
      setActiveShopSlug(s.slug);
      const nextSess: AuthSession = {
        userId: session?.userId || 'admin-impersonate',
        email: session?.email || getAdminOwnerEmail() || 'merchant@optiverse.local',
        role: 'merchant',
        shopId: s.id,
      };
      sessionRef.current = nextSess;
      setSession(nextSess);
      await loadShopAdminContext(s.id);
      navigate('/merchant');
      toast(`دخلت كمتجر: ${s.name}`);
    },
    [loadShopAdminContext, navigate, session, toast]
  );

  const loadAdminDemoStore = useCallback(async (): Promise<Shop | null> => {
    if (!supabase) {
      const demo = shopsRef.current.find((s) => s.isDemoAdminStore) || null;
      if (demo) setDemoShop(demo);
      return demo;
    }
    if (!sessionRef.current?.userId || !isAdminRole(sessionRef.current?.role)) {
      return null;
    }
    const liveSess = await ensureReadySupabaseSession();
    if (!liveSess?.user) {
      return null;
    }
    try {
      const res = await cachedQuery('shops:demo_admin', async () => {
        const r = await supabase!
          .from('shops')
          .select(SHOP_DETAIL_COLS)
          .eq('is_demo_admin_store', true)
          .maybeSingle();
        if (r.error) logSupabaseError('loadAdminDemoStore', r.error);
        return r;
      });
      if (res.error) {
        throw res.error;
      }
      if (res.data) {
        const mapped = mapDbShopRow(res.data);
        setDemoShop(mapped);
        setShops((prev) => [mapped, ...prev.filter((s) => s.id !== mapped.id)]);
        return mapped;
      }
      return null;
    } catch (err) {
      logSupabaseError('loadAdminDemoStore', err);
      throw err;
    }
  }, []);

  const switchToAdminDemoStore = useCallback(async () => {
    if (!supabase) {
      const demo = demoShop || shops.find((s) => s.isDemoAdminStore) || shops[0];
      if (demo) {
        setDemoShop(demo);
        setAdminPreviewShopId(demo.id);
        setActiveShopSlug(demo.slug);
        navigate('/merchant');
        toast('🧪 تم الدخول لوضع معاينة متجر الديمو');
        return;
      }
      toast('لا يوجد متجر ديمو مسجل في النظام');
      return;
    }

    try {
      let target: Shop | null = demoShop;
      if (!target) {
        target = await loadAdminDemoStore();
      }
      if (!target && shopsRef.current.length) {
        target = shopsRef.current.find((s) => s.isDemoAdminStore) || null;
      }

      if (!target) {
        toast('لا يوجد متجر ديمو مسجل في النظام');
        return;
      }

      setDemoShop(target);
      setAdminPreviewShopId(target.id);
      setActiveShopSlug(target.slug);
      await loadShopAdminContext(target.id);
      navigate('/merchant');
      toast('🧪 تم الدخول لوضع معاينة متجر الديمو');
    } catch (err) {
      logSupabaseError('switchToAdminDemoStore', err);
      toast(formatSupabaseError(err, 'تعذر فتح متجر الديمو حالياً'));
    }
  }, [demoShop, loadAdminDemoStore, loadShopAdminContext, navigate, shops, toast]);

  const exitAdminPreview = useCallback(() => {
    setAdminPreviewShopId(null);
    navigate('/admin');
    toast('تمت العودة للوحة الإدارة العليا');
  }, [navigate, toast]);

  const exportFullBackup = useCallback(async () => {
    let payload: any = null;
    if (supabase && isAdminRole(session?.role)) {
      try {
        const { data, error } = await supabase.functions.invoke('optiverse-admin', {
          body: { action: 'export_backup' },
        });
        if (!error && data && !data.error) {
          payload = data;
        }
      } catch {
        // fallback cleanly
      }
    }

    if (!payload) {
      payload = {
        exported_at: new Date().toISOString(),
        shops,
        products,
        crmCustomers,
        inquiries: inq,
        lensTypes,
        brands,
        extras,
        plans,
        platformSettings,
        payments,
        auditLogs,
      };
    }

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `optiverse-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('تم تصدير نسخة احتياطية كاملة (JSON) ✓');
  }, [session?.role, shops, products, crmCustomers, inq, lensTypes, brands, extras, plans, platformSettings, payments, auditLogs, toast]);

  return (
    <Ctx.Provider
      value={{
        route,
        navigate,
        toast,
        modal,
        setModal,
        session,
        setSession,
        authLoading,
        signInWithSupabase,
        signInUnified,
        signInWithGoogle,
        registerMerchant,
        signOut,
        getAccessToken,
        platformSettings,
        savePlatformSettings,
        shops,
        setShops,
        activeShop,
        userMerchantShop: userMerchantShop ?? null,
        userHasShop,
        refreshUserSessionAndShop,
        setActiveShopSlug,
        updateShop,
        saveShopLensConfigs,
        addTopUpCredits,
        adminTopUpShopAiCredits,
        addShopManual,
        extraShops,
        setExtraShops,
        products,
        setProducts,
        addProduct,
        addProductsBulk,
        updateProduct,
        updateProductStock,
        updateProductsBatch,
        toggleProductPublished,
        softDeleteProductByCode,
        softDeleteProductById,
        updateProductDiscount,
        reviews,
        addProductReview,
        inq,
        setInq,
        addInquiry,
        updateInquiry,
        crmCustomers,
        addCrmCustomer,
        markCrmRecallSent,
        lensTypes,
        setLensTypes,
        brands,
        setBrands,
        extras,
        setExtras,
        syncCatalogItem,
        plans,
        setPlans,
        savePlan,
        payments,
        setPayments,
        recordPayment,
        auditLogs,
        logAudit,
        fav,
        setFav,
        cart,
        setCart,
        enterShopAsMerchant,
        switchToAdminDemoStore,
        exportFullBackup,
        uploadAssetToStorage,
        uploadRxPrescriptionToStorage,
        hydrateFromSupabase,
        fetchStorefrontProductsPage,
        fetchProductDetails,
        fetchPublicShopBySlug,
        fetchPublicProductById,
        fetchDirectoryShopsPage,
        fetchMerchantProductsPage,
        fetchMerchantInquiriesPage,
        fetchMerchantCrmPage,
        fetchAdminShopsPage,
        fetchAdminPaymentsPage,
        fetchAdminAuditLogsPage,
        fetchAdminStatsSummary,
        loadShopAdminContext,
        demoShop,
        loadAdminDemoStore,
        adminPreviewShopId,
        exitAdminPreview,
      }}
    >
      {children}
      {tst && (
        <div className="fixed z-[120] bottom-[calc(5.25rem+env(safe-area-inset-bottom))] inset-x-0 flex justify-center pointer-events-none px-3 sm:px-4">
          <div className="pop glass-s max-w-[calc(100vw-1.5rem)] sm:max-w-md px-4 sm:px-5 py-3 rounded-2xl font-bold text-xs sm:text-sm shadow-2xl border border-teal-400/40 flex items-center gap-2 text-center break-words">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" className="tx-acc shrink-0">
              <path d="M20 6 9 17l-5-5" />
            </svg>
            <span className="min-w-0">{tst}</span>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
