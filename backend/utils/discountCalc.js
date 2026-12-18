// Sepetteki ürünleri gruplarına/özel personel fiyatlarına göre indirime tabi tutar.
// Hem kart ödemesi hem "mağazada öde" akışı tarafından ortak kullanılır.
//
// Fiyatlar ASLA istemciden alınmaz: her satırın fiyatı ürün kaydındaki boyun fiyatından
// (+ ekstra shot ise ayarlardaki ekstra shot ücreti) sunucuda hesaplanır. İstemcinin
// gönderdiği item.price yok sayılır.
const settings = require('./settings');
const productStore = require('./productStore');
const { getGroupForProduct, DEFAULT_GROUP_KEY } = require('./discountGroups');
const monthlyTiers = require('./monthlyTiers');

const MAX_QTY = 50;

// Sepet geçersizse (adet, boy, ürün) fırlatılır; route'lar 400 + message ile döner.
class CartError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CartError';
    this.status = 400;
  }
}

const round2 = (n) => Math.round(n * 100) / 100;
const hasStaffPrice = (size) => size && size.staffPrice !== undefined && size.staffPrice !== null && size.staffPrice !== '';

function findSize(product, sizeLabel) {
  const wanted = String(sizeLabel || '').trim();
  const sizes = Array.isArray(product.sizes) ? product.sizes : [];
  const exact = sizes.find((s) => String((s && s.label) || '').trim() === wanted);
  if (exact) return exact;
  // Tek boylu ürün: boy gönderilmediyse o tek boy kabul edilir
  if (!wanted && sizes.length === 1) return sizes[0];
  return null;
}

// İstemciden gelen sepeti doğrular ve her satırı sunucu fiyatıyla yeniden kurar.
// Dönen satırlar siparişe olduğu gibi kaydedilebilir (admin ve bildirimler gerçek fiyatı görür).
async function priceItems(items, { products, currentSettings } = {}) {
  if (!Array.isArray(items) || !items.length) throw new CartError('Sepet boş');
  const allProducts = products || await productStore.loadProducts();
  const cfg = currentSettings || await settings.loadSettings();
  const extraShotPrice = Number(cfg.extraShotPrice) || 0;

  return items.map((raw) => {
    const item = raw && typeof raw === 'object' ? raw : {};
    const product = allProducts.find((p) => p.id === item.productId);
    if (!product) throw new CartError(`${item.name || 'Bir ürün'} şu an satışta değil. Lütfen sepetinden çıkarıp tekrar dene.`);

    const qty = Number(item.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      throw new CartError(`${product.name} için adet 1 ile ${MAX_QTY} arasında olmalı.`);
    }

    const size = findSize(product, item.size);
    if (!size) {
      throw new CartError(`${product.name} için seçilen boy (${item.size || 'boy seçilmedi'}) artık mevcut değil. Lütfen ürünü sepetinden çıkarıp yeniden ekle.`);
    }

    const extraShot = !!item.extraShot;
    const basePrice = Number(size.price) || 0;
    const price = round2(basePrice + (extraShot ? extraShotPrice : 0));

    return {
      productId: product.id,
      name: product.name,
      size: size.label || null,
      price, // birim fiyat (ekstra shot dahil), sunucu hesabı
      basePrice,
      extraShotPrice: extraShot ? extraShotPrice : 0,
      qty,
      extras: Array.isArray(item.extras) ? item.extras : [],
      intensity: typeof item.intensity === 'string' ? item.intensity.slice(0, 20) : 'normal',
      extraShot,
      note: typeof item.note === 'string' ? item.note.slice(0, 300) : '',
    };
  });
}

async function calculateDiscount(rawItems, isStaff, options = {}) {
  const { customerId, useMonthlyTier } = options;
  const allProducts = await productStore.loadProducts();
  const currentSettings = await settings.loadSettings();
  const items = await priceItems(rawItems, { products: allProducts, currentSettings });

  const subtotal = round2(items.reduce((sum, item) => sum + item.price * item.qty, 0));
  let discountAmount = 0;
  const discountBreakdown = [];

  if (isStaff) {
    const groupTotals = {};

    for (const item of items) {
      const product = allProducts.find((p) => p.id === item.productId);
      const size = product && findSize(product, item.size);

      // Personel indirimi boyun fiyatına uygulanır; ekstra shot ürün sayfasındaki gibi tam ücretli kalır.
      if (hasStaffPrice(size)) {
        const amount = Math.max(0, item.basePrice - Number(size.staffPrice)) * item.qty;
        discountAmount += amount;
        if (amount > 0) discountBreakdown.push({ group: 'ozel', percent: null, amount: round2(amount) });
        continue;
      }

      const group = product ? getGroupForProduct(product) : DEFAULT_GROUP_KEY;
      groupTotals[group] = (groupTotals[group] || 0) + item.basePrice * item.qty;
    }

    Object.keys(groupTotals).forEach((group) => {
      const pct = currentSettings.staffDiscountByGroup[group] ?? 0;
      const amount = groupTotals[group] * (pct / 100);
      discountAmount += amount;
      if (amount > 0) discountBreakdown.push({ group, percent: pct, amount: round2(amount) });
    });
  }

  let appliedTier = null;
  if (customerId && useMonthlyTier) {
    const tier = await monthlyTiers.getUnclaimedTier(customerId, isStaff);
    if (tier) {
      discountAmount += tier.discount;
      discountBreakdown.push({ group: 'aylik', percent: null, amount: tier.discount });
      appliedTier = tier;
    }
  }

  const total = round2(subtotal - discountAmount);
  return { items, subtotal, discountAmount: round2(discountAmount), discountBreakdown, total: Math.max(0, total), appliedTier };
}

module.exports = { calculateDiscount, priceItems, CartError, MAX_QTY };
