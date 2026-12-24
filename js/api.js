// Подключение к Supabase и состояние пользователя (кто вошёл, от имени какой организации действует)
import { t } from './i18n.js';

const { createClient } = window.supabase;

const cfg = window.RUIN_CONFIG || {};
export const configured = cfg.SUPABASE_URL && !cfg.SUPABASE_URL.includes('YOUR-PROJECT');

// Ссылка «Забыли пароль?» из письма открывает сайт с #access_token=…&type=recovery.
// Библиотека Supabase сразу стирает адрес и шлёт сигнал PASSWORD_RECOVERY раньше, чем сайт успевает
// на него подписаться, — поэтому замечаем восстановление сами, до создания клиента, и потом открываем #/reset.
export const passwordRecovery = /[#&]type=recovery(&|$)/.test(location.hash) || /[?&]type=recovery(&|$)/.test(location.search);

export const sb = configured ? createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
}) : null;

export const state = {
  user: null,        // auth user
  profile: null,     // profiles row
  orgs: [],          // [{...organization, role}]
  org: null,         // текущий рабочий контекст (BR-ORG-04)
  categories: [],
  counters: {}
};

const CTX_KEY = 'ruin.ctx';

// Понятные сообщения вместо технических ошибок
export function humanError(err) {
  const m = err?.message || String(err);
  if (/Invalid login credentials/i.test(m)) return t('Неверный email или пароль', 'Wrong email or password');
  if (/Email not confirmed/i.test(m)) return t('Подтвердите email по ссылке из письма', 'Confirm your email using the link we sent');
  if (/User already registered/i.test(m)) return t('Пользователь с таким email уже есть. Попробуйте войти', 'This email is already registered. Try logging in');
  if (/Password should be/i.test(m)) return t('Пароль слишком простой: минимум 10 символов', 'Password too weak: at least 10 characters');
  if (/rate limit/i.test(m)) return t('Слишком много попыток. Подождите немного', 'Too many attempts. Please wait a little');
  if (/Failed to fetch|NetworkError/i.test(m)) return t('Нет связи с сервером. Проверьте интернет', 'No connection to the server. Check your internet');
  if (/JWT expired/i.test(m)) return t('Сессия истекла — войдите снова', 'Session expired — please log in again');
  if (/violates row-level security|permission denied/i.test(m)) return t('Недостаточно прав для этого действия', 'You do not have permission for this action');
  if (/orders_title_check/.test(m)) return 'Коротко опишите задачу: от 3 до 150 символов';
  if (/check constraint|violates|null value in column/i.test(m)) return 'Некоторые поля заполнены неверно — проверьте форму и попробуйте снова';
  return m;
}

export async function rpc(name, args = {}) {
  const { data, error } = await sb.rpc(name, args);
  if (error) throw new Error(humanError(error));
  return data;
}

// Выполнить запрос PostgREST и вернуть data или выбросить понятную ошибку
export async function q(builder) {
  const { data, error, count } = await builder;
  if (error) throw new Error(humanError(error));
  return count != null && Array.isArray(data) ? Object.assign(data, { total: count }) : data;
}

export async function loadCategories() {
  if (state.categories.length) return state.categories;
  state.categories = await q(sb.from('categories').select('*').order('sort'));
  return state.categories;
}
export const categoryById = (id) => state.categories.find((c) => c.id === Number(id));

// Редакция согласия на обработку ПДн и пользовательского соглашения. Поменяли текст — повысьте версию, и пользователи подтвердят заново.
export const CONSENT_VERSION = '2026-12-24';

// Выход. Если сервер не ответил (VPN, блокировщик, обрыв связи), библиотека оставляет сессию —
// тогда сами убираем её из этого браузера и перезагружаем страницу.
export async function signOutSafe(scope = 'local') {
  let error = null;
  try {
    const res = await Promise.race([sb.auth.signOut({ scope }), new Promise((r) => setTimeout(() => r({ error: new Error('timeout') }), 8000))]);
    error = res?.error || null;
  } catch (e) { error = e; }
  if (error) console.warn('signOut:', error);
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  if (error || session) {
    Object.keys(localStorage).filter((k) => /^sb-.+-auth-token/.test(k)).forEach((k) => localStorage.removeItem(k));
    location.replace(location.pathname + '#/');
    location.reload();
    return false;
  }
  return true;
}

export async function loadMe() {
  const { data: { session } } = await sb.auth.getSession();
  state.user = session?.user || null;
  state.profile = null; state.fullAccess = null; state.orgs = []; state.org = null;
  state.counters = {};
  state.needConsent = false;
  state.consentUnavailable = Boolean(state.user);
  if (!state.user) return;
  const uid = state.user.id;
  try {
    const {data, error} = await sb.from('user_consents').select('doc').eq('user_id', uid)
      .eq('version', CONSENT_VERSION).in('doc', ['pd_consent', 'terms']);
    if (uid !== state.user?.id || error || !Array.isArray(data)) return;
    const docs = new Set(data.map(row => row.doc));
    state.needConsent = !docs.has('pd_consent') || !docs.has('terms');
    state.consentUnavailable = false;
    if (state.needConsent) return;
  } catch { return; }
  const [profile, members] = await Promise.all([
    q(sb.from('profiles').select('*').eq('id', state.user.id).maybeSingle()),
    q(sb.from('organization_members').select('role,status,organizations(*)').eq('user_id', state.user.id).eq('status', 'ACTIVE'))
  ]);
  if (uid !== state.user?.id) return;
  // Privileged UI follows the same server checks as the protected actions.
  // A failed lookup must never inherit another account's permissions.
  let fullAccess = null;
  if (profile?.is_platform_admin === true && profile.id === uid) {
    try {
      const [users, edit] = await Promise.all([sb.rpc('can_see_users'), sb.rpc('can_edit_all')]);
      if (uid !== state.user?.id) return;
      fullAccess = { uid, users: !users.error && users.data === true, edit: !edit.error && edit.data === true };
    } catch { /* fail closed, standard account features remain available */ }
    if (uid !== state.user?.id) return;
  }
  state.fullAccess = fullAccess;
  state.profile = profile;
  state.orgs = (members || []).map((m) => ({ ...m.organizations, role: m.role }))
    .sort((a, b) => (a.type === 'PERSON') - (b.type === 'PERSON') || a.created_at.localeCompare(b.created_at));
  // Есть ли у организации сделки/техника в роли исполнителя или заказчика — даже если галочку роли потом сняли.
  // Иначе старые сделки и техника пропадают из меню (их не видно и не завершить).
  try {
    const ids = state.orgs.map((o) => o.id);
    if (ids.length) {
      const [pd, cd, eq] = await Promise.all([
        sb.from('deals').select('provider_org_id').in('provider_org_id', ids).limit(1000),
        sb.from('deals').select('customer_org_id').in('customer_org_id', ids).limit(1000),
        sb.from('equipment').select('org_id').in('org_id', ids).neq('status', 'ARCHIVED').limit(2000)]);
      const prov = new Set([...(pd.data || []).map((r) => r.provider_org_id), ...(eq.data || []).map((r) => r.org_id)]);
      const cust = new Set((cd.data || []).map((r) => r.customer_org_id));
      state.orgs.forEach((o) => { o.has_provider_data = prov.has(o.id); o.has_customer_data = cust.has(o.id); });
    }
  } catch {}
  let saved = null;
  try { saved = localStorage.getItem(CTX_KEY); } catch {}
  state.org = state.orgs.find((o) => o.id === saved) || state.orgs[0] || null;
}

// Показывать ли разделы роли: галочка роли включена ИЛИ по этой роли уже есть сделки/техника
export const actsAsProvider = (o = state.org) => !!(o && (o.can_provide || o.has_provider_data));
export const actsAsCustomer = (o = state.org) => !!(o && (o.can_order || o.has_customer_data));

export function setOrg(id) {
  state.org = state.orgs.find((o) => o.id === id) || state.org;
  try { localStorage.setItem(CTX_KEY, state.org.id); } catch {}
}

export async function refreshCounters() {
  if (!state.org) { state.counters = {}; return; }
  try { state.counters = await rpc('my_counters', { p_org: state.org.id }) || {}; } catch { state.counters = {}; }
  // Раздельные счётчики «нужно ваше действие» для сделок заказчика и исполнителя
  // плюс «ждёт другую сторону» и действия, которые ждут вас в других ваших организациях
  try {
    const ids = state.orgs.map((o) => o.id);
    const [asProv, asCust] = await Promise.all([
      sb.from('deals').select('provider_org_id,status').in('provider_org_id', ids).in('status', ['AWAITING_CONFIRMATION', 'COMPLETION_PENDING']),
      sb.from('deals').select('customer_org_id,status').in('customer_org_id', ids).in('status', ['AWAITING_CONFIRMATION', 'COMPLETION_PENDING'])
    ]);
    const need = {};
    const c = state.counters;
    c.deals_provider = 0; c.deals_customer = 0; c.deals_provider_wait = 0; c.deals_customer_wait = 0;
    for (const d of asProv.data || []) {
      const mine = d.provider_org_id === state.org.id;
      if (d.status === 'AWAITING_CONFIRMATION') { if (mine) c.deals_provider++; else need[d.provider_org_id] = (need[d.provider_org_id] || 0) + 1; }
      else if (mine) c.deals_provider_wait++;
    }
    for (const d of asCust.data || []) {
      const mine = d.customer_org_id === state.org.id;
      if (d.status === 'COMPLETION_PENDING') { if (mine) c.deals_customer++; else need[d.customer_org_id] = (need[d.customer_org_id] || 0) + 1; }
      else if (mine) c.deals_customer_wait++;
    }
    // Продления, которые ждут ответа от моей стороны, — тоже «нужно ваше действие»
    const { data: exts } = await sb.from('deal_extensions').select('deal_id,requested_by_org,deals(customer_org_id,provider_org_id)').eq('status', 'REQUESTED');
    c.ext_wait = {};
    for (const x of exts || []) {
      const d = x.deals; if (!d) continue;
      const me = [d.customer_org_id, d.provider_org_id].find((id) => ids.includes(id) && id !== x.requested_by_org);
      if (!me) continue;
      if (me !== state.org.id) { need[me] = (need[me] || 0) + 1; continue; }
      c.ext_wait[x.deal_id] = true;
      if (me === d.provider_org_id) c.deals_provider++; else c.deals_customer++;
    }
    c.other_orgs = need;
  } catch {}
  await Promise.all([feedCounter(), crmCounter(), adminCounters(), fleetCounter(), activeCounters()]);
}

// «Идёт работа» (12.11.2026, строка «Мои дела» на телефоне и серые счётчики в меню): сколько всего открытых
// заказов, активных сделок и предложений на рассмотрении — чтобы не искать эти разделы прокруткой.
async function activeCounters() {
  const o = state.org, c = state.counters;
  c.orders_open = 0; c.deals_customer_active = 0; c.deals_provider_active = 0; c.offers_open = 0;
  if (!o) return;
  const LIVE_DEALS = ['AWAITING_CONFIRMATION', 'CONFIRMED', 'IN_PROGRESS', 'COMPLETION_PENDING'];
  const cnt = async (b) => { try { const { count, error } = await b; return error ? 0 : (count || 0); } catch { return 0; } };
  const head = { count: 'exact', head: true };
  [c.orders_open, c.deals_customer_active, c.deals_provider_active, c.offers_open] = await Promise.all([
    cnt(sb.from('orders').select('id', head).eq('customer_org_id', o.id).in('status', ['PUBLISHED', 'OFFERS_RECEIVED', 'NEGOTIATION'])),
    cnt(sb.from('deals').select('id', head).eq('customer_org_id', o.id).in('status', LIVE_DEALS)),
    cnt(sb.from('deals').select('id', head).eq('provider_org_id', o.id).in('status', LIVE_DEALS)),
    cnt(sb.from('offers').select('id', head).eq('provider_org_id', o.id).in('status', ['SUBMITTED', 'SELECTED']))
  ]);
}

// «Моя техника»: опубликованная техника, у которой календарь не подтверждали больше CAL_STALE_DAYS дней.
// Через 7 дней в каталоге появится «Доступность уточняется» — просим подтвердить заранее (v=78).
export const CAL_STALE_DAYS = 5;
export const calStale = (e) => e.status === 'PUBLISHED' && !e.is_demo
  && (!e.availability_confirmed_at || Date.now() - new Date(e.availability_confirmed_at) > CAL_STALE_DAYS * 864e5);
async function fleetCounter() {
  const c = state.counters;
  c.fleet_stale = 0;
  if (!state.org) return;
  try {
    const before = new Date(Date.now() - CAL_STALE_DAYS * 864e5).toISOString();
    const { count, error } = await sb.from('equipment').select('id', { count: 'exact', head: true })
      .eq('org_id', state.org.id).eq('status', 'PUBLISHED').eq('is_demo', false).eq('listed', true)
      .or(`availability_confirmed_at.is.null,availability_confirmed_at.lt.${before}`);
    if (!error) c.fleet_stale = count || 0;
  } catch {}
}

// Просмотренные заказы ленты — отдельно для каждой организации (в этом браузере)
const seenKey = () => 'ruin.seenOrders:' + state.org?.id;
export function seenOrders() {
  try { return new Set(JSON.parse(localStorage.getItem(seenKey()) || '[]')); } catch { return new Set(); }
}
export function markOrderSeen(id) {
  const s = seenOrders(); s.add(id);
  try { localStorage.setItem(seenKey(), JSON.stringify([...s].slice(-500))); } catch {}
}

// «Лента заказов»: новые открытые заказы под мою технику (или личные запросы мне), которые я ещё не открывал и не ответил
async function feedCounter() {
  const o = state.org, c = state.counters;
  c.feed_new = 0; c.feed_open = 0; c.dates_pending = 0; c.dates_pending_orders = [];
  if (!o?.can_provide || o.verification_status !== 'VERIFIED') return;
  // Заказчик изменил даты — мои предложения ждут подтверждения новых дат (SQL 26). Это «нужно ваше действие».
  try {
    const p = await q(sb.from('offers').select('order_id').eq('provider_org_id', o.id).eq('status', 'SUBMITTED').eq('dates_pending', true));
    c.dates_pending_orders = [...new Set(p.map((x) => x.order_id))];
    c.dates_pending = c.dates_pending_orders.length;
  } catch {}
  try {
    const [eq, orders] = await Promise.all([
      q(sb.from('equipment').select('category_id').eq('org_id', o.id).eq('status', 'PUBLISHED')),
      q(sb.from('orders').select('id,category_id,visibility,invited_org_id').in('status', ['PUBLISHED', 'OFFERS_RECEIVED'])
        .gt('deadline_at', new Date().toISOString()).neq('customer_org_id', o.id).limit(300))
    ]);
    const cats = new Set(eq.map((e) => e.category_id));
    const fit = orders.filter((x) => (x.visibility === 'DIRECT' ? x.invited_org_id === o.id : cats.has(x.category_id)));
    if (!fit.length) return;
    const offered = new Set((await q(sb.from('offers').select('order_id').eq('provider_org_id', o.id).in('order_id', fit.map((x) => x.id)))).map((x) => x.order_id));
    const seen = seenOrders();
    // 12.11.2026 (Этибар): прямая заявка на мою технику (DIRECT) держит счётчик, пока я не отвечу предложением
    // или не откажусь (SQL 33) — просмотр её не сбрасывает. Заявки с биржи — как раньше, до просмотра.
    const due = fit.filter((x) => !offered.has(x.id) && (x.visibility === 'DIRECT' || !seen.has(x.id)));
    c.feed_new = due.length;
    c.feed_open = fit.filter((x) => !offered.has(x.id)).length; // все открытые заказы под мою технику без моего ответа
    c.feed_new_ids = due.map((x) => x.id);
  } catch {}
}

// «Рабочий стол»: напоминания, срок которых наступил (таблица появляется после 07_crm.sql)
async function crmCounter() {
  const c = state.counters;
  c.crm_due = 0;
  if (!state.org) return;
  try {
    const { count, error } = await sb.from('deal_notes').select('id', { count: 'exact', head: true })
      .eq('org_id', state.org.id).eq('done', false).not('remind_on', 'is', null).lte('remind_on', mskDate(0));
    if (!error) c.crm_due = count || 0;
  } catch {}
}

// Очереди админки: что ждёт решения администратора
async function adminCounters() {
  const c = state.counters;
  c.admin = null;
  if (!isAdmin()) return;
  const n = async (b) => { const { count, error } = await b; return error ? 0 : count || 0; };
  const head = { count: 'exact', head: true };
  try {
    // Претензии убраны с сайта (11.11.2026) — в очередь админа не входят
    // Отзывы на модерации (SQL 24) тоже входят в счётчик «Админка» в меню (v=75)
    const [orgs, equipment, reports, reviews] = await Promise.all([
      n(sb.from('organizations').select('id', head).eq('verification_status', 'PENDING_REVIEW')),
      n(sb.from('equipment').select('id', head).eq('status', 'PENDING_MODERATION').eq('listed', true)),
      n(sb.from('listing_reports').select('id', head).eq('status', 'NEW')),
      n(sb.from('reviews').select('id', head).in('status', ['PENDING', 'SUBMITTED']))
    ]);
    c.admin = { orgs, equipment, reports, reviews, total: orgs + equipment + reports + reviews };
  } catch {}
}

// Дата по Москве в формате ГГГГ-ММ-ДД со сдвигом в днях
export function mskDate(add = 0) {
  return new Date(Date.now() + add * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
}

export const isAdmin = () => !!state.user?.id && state.profile?.id === state.user.id && state.profile.is_platform_admin === true;
const hasGrant = key => isAdmin() && state.fullAccess?.uid === state.user.id && state.fullAccess[key] === true;
export const canEditAll = () => hasGrant('edit');
export const canSeeUsers = () => hasGrant('users');
export const canManage = (org = state.org) => org && ['OWNER', 'ADMIN', 'MANAGER'].includes(org.role);
export const isOwnerAdmin = (org = state.org) => org && ['OWNER', 'ADMIN'].includes(org.role);

// Загрузка фото техники в Storage: папка = id организации (политика photos_insert)
export async function uploadPhoto(orgId, file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Можно JPEG, PNG или WebP');
  if (file.size > 10 * 1024 * 1024) throw new Error('Файл больше 10 МБ');
  const blob = await shrinkImage(file);
  const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
  const path = `${orgId}/${crypto.randomUUID()}.${ext}`;
  const { error } = await sb.storage.from('equipment-photos').upload(path, blob, { contentType: blob.type, upsert: false });
  if (error) throw new Error(humanError(error));
  return sb.storage.from('equipment-photos').getPublicUrl(path).data.publicUrl;
}

// Уменьшаем фото до 1600 px и пересохраняем через canvas — заодно удаляются EXIF и геометки (D8)
async function shrinkImage(file) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return await new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.85));
}
